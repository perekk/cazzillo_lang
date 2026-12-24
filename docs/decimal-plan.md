# Decimal numbers: staged plan

Status: stage 0 (this plan only), written 2026-12-24
after the design discussion with Perekk the same day.
No compiler code changes in stage 0. This plan is
written to be executable from a clean chat with no
other context: decisions, stage order, acceptance
criteria, gates, open questions and stop criteria are
below. It is also written as a record: if a stage
turns out harder than expected, the retrospective
section at the end is where the surprise, its cause
and the lesson get written down, so the design can be
corrected from evidence instead of from memory.

Base: local `18dbd45` (pushed as `zp-registers`
`c381583`). Targets at this base: C64 (zp backend by
default), VIC-20 (definable RAM layouts), Atari VCS,
Amiga bare metal and AmigaDOS command, x86-64
Linux/FreeBSD, and the simulator.

## 1. Goal and principles

The goal is a `Decimal` type usable for money and
management ("gestionale") arithmetic: exact base-10
fixed point, deterministic on every machine, with
commercial rounding where rescaling is unavoidable.

Binding principles, settled 2026-12-24:

1. **Decimal is a library, not a core type.** The core
   gains general mechanisms (complete integer family,
   type unions, a definitions dictionary with declared
   core signatures and operator overloading, a
   printing protocol). `Decimal` itself lives in
   `lib/decimal.cazz`, built on the signed 8-byte
   integer. If Decimal later proves hot enough to
   deserve native support, that promotion is a
   measured decision with the same user surface, not
   a starting assumption.
2. **No floating point in this plan.** IEEE float is
   a different, later conversation, only where
   hardware supports it, with named refusals
   elsewhere. Decimal fixed point reuses integer
   arithmetic and behaves identically everywhere.
3. **Small machines refuse by name.** The VCS keeps
   Byte/Number/Bool and refuses Long, 2Long, Decimal
   and the wide signed types with clear compile-time
   errors, exactly as it already refuses heap arrays,
   structs and runtime strings. C64 and VIC-20 keep
   the bump arena and no heap control; their Decimal
   costs are declared, not hidden (section 2.5).
4. **Existing unsigned code does not change.** The
   golden corpus protects it: every stage must show
   zero changes to existing entries unless a change
   is declared, explained and approved. Byte op Byte
   stays Byte, Number stays the unsigned machine
   word, Long stays unsigned 32-bit.
5. **The simulator is the reference definition.**
   New semantics land in the simulator first (or with
   a pure-Cazzillo `sim` reference body where that is
   the established pattern), then in backends one at
   a time, each checked against the reference.
6. **Refusals are named, never silent.** Ambiguous
   overload, undetermined union type, bitwise on
   Decimal, poke of a Decimal: each is a compile-time
   error that names the operation, the types and the
   remedy. No arbitrary choice, no silent widening,
   no invented promotion.
7. **Syntax stays Cazzillo.** No imported operators:
   no pipes in unions, no two-block function
   definitions. A definition is a name, `:[`, and one
   block holding typed parameters first and body
   after:

   ```
   'lunghezza :[ 'l ListaInteri   l # ]
   ```

## 2. Stage 1: complete integer family

### 2.1 Types

| Type | Width | Signed |
| --- | ---: | --- |
| `Byte` / `SByte` | 1 byte | no / yes |
| `Number` / `SNumber` | machine word | no / yes |
| `Long` / `SLong` | 4 bytes | no / yes |
| `2Long` / `S2Long` | 8 bytes | no / yes |

- `2Long` is a general native primitive, not a
  Decimal substrate only: CRC-64, hashes, timestamps
  and 64-bit arithmetic are its other customers.
- Signed variants are one-word type names (`SByte`,
  not `Byte Signed`), consistent with Byte/Number/
  Long/Bool/String and avoiding a parser special
  case for a two-word constructor.
- Number keeps its target width (16 on C64/VIC-20,
  32 on Amiga, 64 on x86-64); SNumber follows it.
  Long/SLong are fixed 32-bit and 2Long/S2Long fixed
  64-bit on every target that accepts them.

### 2.2 Semantics, declared once

- Two's complement, wrap modulo 2^width, signed and
  unsigned alike. The bit patterns already exist
  today (`0 - n`); this stage adds the signed
  interpretation where it is missing.
- Bit-identical operations, no new work: addition,
  subtraction, multiplication, `band`, `bor`, `bxor`,
  `bnot`, `shl`, equality.
- Signed interpretation required: comparisons
  (`<`, `>`, `<=`, `>=`), printing and literal
  parsing with sign, division and modulo truncated
  toward zero with remainder taking the dividend's
  sign, `shr` arithmetic for signed types and logical
  for unsigned, negation and `abs`-style edge cases
  (the most negative value wraps to itself, declared).
- Division by zero keeps the established RISC-V
  style everywhere, simulator and macro folding
  included: quotient all ones, remainder the
  dividend, at the type's width and signedness.
- Shift at or beyond the width is 0, as today;
  arithmetic `shr` of a negative value sign-fills
  within the width.
- Widening: signed widens with sign extension,
  unsigned with zero extension. Same-width
  signed/unsigned cast is a bit reinterpretation at
  zero cost, explicit in source.
- Literal adaptation follows the existing Byte
  rules, extended: a literal adapts to the signed
  type in the same contexts where it adapts today,
  with range checks against the signed range;
  out-of-range is a compile error. Negative literals
  in signed contexts are in range by the same rule.
- Indices and steps: using a signed value where an
  index or step is required is checked; a provably
  or dynamically negative index is an error, never a
  silent huge unsigned offset.

### 2.3 Representation per target

- x86-64: 2Long/S2Long in a qword register, native
  64-bit arithmetic; Byte keeps its current 8-byte
  slot representation (packed Byte arrays remain a
  separate future lever, not this plan).
- Amiga (68000): 2Long/S2Long in a register pair,
  runtime routines for 64-bit multiply/divide where
  the CPU has none, DCE'd when unreached.
- C64/VIC-20 (6502): 2Long/S2Long as 8-byte values,
  zero-page pool pressure declared (section 2.5),
  arithmetic in runtime routines in
  `lib/runtime.cazz` with `sim` reference bodies.
- VCS: Long, SLong, 2Long, S2Long and Decimal are
  refused by name. Whether SByte/SNumber are cheap
  enough to accept on VCS is an open decision
  (section 8), defaulting to refusal until measured.

### 2.4 Literals and casts

- Existing postfix cast family (`!<` to Byte, `!l`
  to Long) extends by analogy; the exact spellings
  for the new types are an open decision, with `!d`
  reserved for Decimal conversion (section 5).
- The name `2Long` starts with a digit: the lexer
  must be verified to accept it as a type name, or
  the name changes before stage 1 lands. This is a
  stage-1 entry check, not a surprise to discover
  mid-stage.

### 2.5 Declared costs on C64 and VIC-20

- An 8-byte value costs 8 bytes in arrays, structs
  and slots; no packing magic.
- Zero-page pool is 31 bytes by default with a
  19-byte parameter reserve: a few live 2Long values
  exhaust it, and the fallback report must say so.
- 64-bit multiply/divide are runtime routines:
  correct first, measured after; table or strength
  tricks only as general optimisations with proof.
- VIC-20 unexpanded and 3k layouts will refuse many
  Decimal programs by size; the error must name the
  layout and the size, as oversize errors already do.

### 2.6 Stage 1 acceptance

- Simulator semantics tests for every signed/2Long
  operation, including edge values (most negative,
  division by zero, shift at width, wrap).
- Targeted backend checks per target that accepts
  the types; named-refusal tests on VCS.
- Golden corpus: zero existing entries changed; new
  entries only for new coverage.
- A dense test file packing many operations, per
  house style; separate files only where a hot-slot
  or performance check needs isolation.

## 3. Stage 2: type unions

### 3.1 Syntax

No pipes. A union is a block of types only, a
declared parser special case, accepted in exactly
two places:

1. **Fake assignment** (semantic value in the parser
   only; no variable, no generated code):

   ```
   'Integer [Byte Number Long 2Long SByte SNumber SLong S2Long]
   ```

2. **Inline in a signature**, as the type of a
   parameter, in function and macro definitions
   alike, including simple functions:

   ```
   'fact :[ 'n [Byte Number]   ... ]
   ```

Outside those two places, a block of only types is
a clear error. A union name starting lowercase is a
compiler **warning**, not an error: type names are
capitalised in Cazzillo, and `'integer [...]` breaks
the convention while remaining valid code. The
symmetric warning (value names starting uppercase)
is an open decision.

A union is an abbreviation recorded in the
dictionary, not a class hierarchy: no subtyping, no
inheritance, no runtime tag. `Integer` means exactly
the listed set, expanded wherever it is used.

### 3.2 Parameterised unions

The block holds type expressions, not only names:

```
'Liste [array Byte array Number array Long]
```

The parser segments the flat block with the type
grammar (`array` consumes exactly one following
type), and refuses anything that is not a valid type
expression, with a precise error.

### 3.3 Where unions may be used

- **Macros: full unions.** A macro knows the
  concrete argument type at application time; the
  signature is the acceptance contract and the
  expansion specialises. Parameterised unions are
  fully at home here.
- **Functions: unions under body verification.** A
  function accepts a union only if one body is
  correct for every member type and the return type
  is determined. Scalar unions (Integer) usually
  qualify; parameterised unions qualify when the
  body never touches an element:

  ```
  'lunghezza :[ 'l ListaInteri   l # ]
  ```

  The length lives in the address/length pair,
  identical for every element type, and the return
  is always Number. One copy of the code serves
  array Byte, array Number and array Long.

  The counter-example is `first`:

  ```
  'first :[ 'l ListaInteri   l at 0 ]
  ```

  Its return type depends on the concrete element
  type, so the dictionary cannot declare it. `first`
  is a macro (specialised at application), or waits
  for type variables, which are explicitly out of
  scope for this plan (section 8).

- **Diagnosis at the point of indeterminacy.** The
  compiler propagates type sets through the body; an
  operation valid for all members with determined
  return keeps the set; where the result would have
  to be a single type but is still a set, compilation
  stops there and says so, naming the operation and
  the remedy. For `first`, the message names
  `l at 0` and suggests a macro or a narrower
  signature. Not a generic error at end of compile:
  the exact point where information is lost.
- Why functions keep unions at all, when a macro
  could substitute: a function has an address (it can
  be passed, tabulated, called indirectly), one
  shared body instead of N expansions (binary size,
  decisive on C64), natural recursion when direct
  recursion arrives, and a contract at a compiled
  library boundary. Macros specialise; functions
  share. The syntax serves both.

### 3.4 Stage 2 acceptance

- Parser tests: fake assignment, inline union,
  parameterised union, lowercase warning, type-only
  block refused elsewhere, invalid type expression
  refused precisely.
- Body-verification tests: `lunghezza` accepted,
  `first` refused at `l at 0` with the named remedy,
  scalar-union function accepted, macro with
  parameterised union specialised per concrete type.
- Golden corpus: zero existing entries changed.

## 4. Stage 3: definitions dictionary and overloading

### 4.1 Core signatures declared

Today the reserved words' coverage is implicit in
the parser. This stage makes it explicit: every
reserved word is seeded into the same definitions
structure user definitions live in, with a declared
signature. The signature language is dictionary
level, not necessarily surface syntax, and must
express at least:

- parameter union (e.g. `+` accepts Integer),
- same-type constraint (both operands of `+` the
  same member type),
- fixed return (comparisons return Bool),
- declared conversion (section 4.3),
- free type (e.g. `print`),
- priority, for infix operators (`+` 80,
  comparisons 70, `and` 60, `or` 50, as today),
- core flag: a core signature cannot be redefined.

The inventory of core signatures is generated and
reviewed as a document before the mechanism lands:
knowing exactly what each reserved word currently
handles is the point of the exercise, and the
inventory is where a wrong assumption gets caught.
This also serves the future self-hosted compiler:
the dictionary is the contract a `cazz.cazz` would
read.

### 4.2 User overloading

The user extends a word with a new typed signature:

```
'+ :[ 'a Decimal 'b Decimal   ... ]
```

Rules:

- The core signature is never redefined; a user
  definition whose signature collides with a core
  signature is a named error.
- Resolution is by operand types at compile time,
  exact signature match; priority is unchanged.
- Ambiguity is a named error listing the candidate
  signatures, never an arbitrary choice.
- Scope is lexical, like nested functions; a library
  exports its overloads by being included.
- The same mechanism covers `-`, `*`, `/`, `mod`,
  comparisons, `inc`/`dec`, `print`/`prin`, and any
  word the dictionary declares extensible. Words
  not declared extensible refuse user signatures by
  name.

### 4.3 Declared conversion absorbs mixed types

Mixed Decimal/integer arithmetic must not explode
into pair definitions (Decimal+Byte, Byte+Decimal,
Decimal+Number, ...). Instead the dictionary holds
a declared conversion rule: an Integer operand
converts to Decimal through one library word before
the unique Decimal+Decimal definition applies.
Literals adapt by the same rule, as Byte literals
already adapt. Truly different paths (integer vs
string) stay separate overload definitions; no
conversion is invented where none is declared, and
a declared conversion never chains silently through
a second conversion.

### 4.4 Stage 3 acceptance

- Core signature inventory reviewed and committed
  as documentation.
- Golden corpus byte-identical for existing code:
  this is the proof that seeding the dictionary
  changed resolution for nobody.
- Overload tests: new signature accepted, core
  collision refused, ambiguity refused with
  candidates listed, mixed types resolved through
  the declared conversion only, undeclared mixed
  types refused.
- Error messages list existing signatures for the
  word, so the dictionary teaches instead of merely
  refusing.

## 5. Stage 4: the Decimal library

### 5.1 Representation

`lib/decimal.cazz` defines Decimal over `S2Long`
scaled by 10^6: six fractional digits, signed,
range roughly ±9.2×10^12 with six decimals. Addition,
subtraction and comparisons are direct S2Long
operations. Multiplication and division rescale,
with commercial rounding (half away from zero is
the working assumption; tie behaviour is an open
decision to confirm before stage 4).

### 5.2 Surface

- Operators `+ - * /` and comparisons by overload
  (section 4.2); mixed Integer/Decimal by declared
  conversion (section 4.3).
- `mod` on Decimal is defined as the scaled
  remainder coherent with truncated division, and
  declared in the library documentation.
- `inc` / `dec` step by 1.000000 (10^6 raw units),
  never by one micro-unit; declared, because the
  alternative would be a trap.
- Postfix `!d` converts any Integer to Decimal, in
  the `!<` / `!l` family: `12 !d` is Decimal twelve.
- Cast Decimal to integer truncates; rounding to
  integer is a separate named word. Both declared.
- `print` / `prin` overloads format with sign and
  decimal point; separator character and trailing
  zero policy are open decisions (section 8).
- A literal with a decimal point is an open
  decision, deliberately not required for stage 4:
  `!d` and library constructors cover the need until
  real usage asks for the literal.
- Overflow wraps as S2Long wraps, declared; a
  checked variant is a library word if ever needed,
  not core behaviour.

### 5.3 The `as-string` protocol

Overloaded `print` covers `print mioDecimal`, but
not a Decimal field inside a struct printed
recursively, nor a Decimal element in a printed
array: there the generated descriptor would emit
the raw scaled integer (12345678 for 12.345678).

The fix is a protocol word. The library defines:

```
'as-string :[ 'd Decimal   ... ]
```

and the compiler rule is single: when recursive
printing must emit a value whose type has an
`as-string` definition in the dictionary, it calls
that definition and prints the resulting string
instead of the default descriptor. One mechanism
covers the standalone value, the struct field and
the array element; `prin` uses it with its label.
The protocol is general: Date, Money, or any user
type with a special representation defines
`as-string` and composite printing respects it.
`as-string` is an ordinary function with a declared
signature, findable in source and useful outside
printing (concatenation, files, logs). Its cost is
one arena string per print; a no-allocation
`print-to` protocol is added only if measured need
appears.

### 5.4 Refusals

- Bitwise `band bor bxor bnot shl shr` on Decimal:
  named type error. The bits of a scaled decimal
  have no meaning; whoever needs the raw value casts
  explicitly to S2Long.
- `poke` / `peek` of a Decimal: refused. Raw memory
  is bytes and addresses; writing the 8 raw bytes is
  an explicit cast plus explicit writes.

### 5.5 Stage 4 acceptance

- Numeric tests against known values: add/subtract
  exact, multiply/divide rescaling with rounding
  cases including ties, comparisons, `mod`, `inc`/
  `dec`, `!d`, truncating cast and rounding word.
- Composite printing tests: struct with a Decimal
  field, array of Decimal, `print` and `prin` both,
  through `as-string`.
- Refusal tests: bitwise and poke on Decimal named.
- Mixed-type tests through the declared conversion.
- A demo/example in house style, and the library
  documented where the other libraries are.

## 6. Primitive panorama against Decimal

Checked 2026-12-24 against the current vocabulary.
Verdict per category: where Decimal stands, and
what mechanism or decision carries it.

| Primitive area | Verdict | Mechanism / decision |
| --- | --- | --- |
| Arithmetic `+ - * / mod` | stands | overload in library; `*`/`/` rescale with commercial rounding; `mod` defined scaled remainder |
| Comparisons `< > <= >= =` | stands | direct S2Long compare, overload, Bool return |
| Bitwise `band bor bxor bnot shl shr` | refused | named type error; explicit cast to S2Long for raw bits |
| `inc` / `dec` | stands | overload, step 1.000000 declared |
| Literals and casts | stands | `!d` conversion; point literal open; integer cast truncates, rounding is a named word |
| Arrays, `at`, `change`, `foreach` | stands | fixed 8-byte element, typed binders; C64 element cost declared |
| Structs and fields | stands | field as S2Long-sized value; `as-string` for composite print |
| `print` / `prin` | stands | overload plus `as-string` protocol for fields/elements |
| Functions, parameters, returns, lexical capture | stands | travels as S2Long (register pair where needed), declared signature |
| `poke` / `peek` | refused | raw memory stays bytes/addresses; explicit cast and writes |
| `error`, strings, join | stands | through `as-string` |
| Macros | stands | typed Decimal capture; concrete type known at application |
| `profile` / `time` | unaffected | keep returning Long |

Conclusion of the panorama: Decimal falls on its
feet everywhere, with three small declared
decisions (`mod`, `inc`/`dec` step, integer cast)
and two honest refusals (bitwise, poke). No
primitive requires Decimal in the core: library
plus overloading plus `as-string` covers the whole
inventory.

## 7. Gates and working rules

- Agile verification, per Perekk 2026-12-24: targeted
  tests during development, full gate when shared
  hooks/semantics genuinely require it and once
  before a push decision; each stage report declares
  its gate scope.
- Golden corpus is the regression oracle for
  existing code at every stage; any existing-entry
  change is declared with its reason before it is
  accepted.
- Stages land in order, each leaving the language
  working; no stage depends on a later stage's
  mechanism. Stage 3 (dictionary) is the
  conceptually delicate one and goes last among the
  mechanisms, with the signature inventory reviewed
  first.
- Stop criteria: if a stage needs a language
  decision not in this plan, stop and ask; if the
  golden corpus moves without explanation, stop and
  find out why before proceeding.
- Local commits per stage, push only on Perekk's
  approval, no attribution lines in commits or
  files.

## 8. Open decisions

Recorded so they are decided consciously, in the
stage that needs them, not discovered by accident:

1. Spelling of casts for SByte/SNumber/SLong/2Long/
   S2Long in the `!<` / `!l` / `!d` family.
2. Lexer acceptance of `2Long` as a name, or a
   rename before stage 1.
3. SByte/SNumber on VCS: accept if measured cheap,
   refuse otherwise; default refusal.
4. Symmetric naming warning (value names starting
   uppercase) alongside the union lowercase warning.
5. Union function bodies: one widened body vs
   per-type specialisation, chosen by the compiler
   or declared; measured on C64 code size.
6. Type variables (`array 'T` with constraints) as
   the generalisation beyond unions: out of scope
   here, separate design conversation when a real
   case asks.
7. Commercial rounding tie behaviour (half away from
   zero assumed) and negative-value rounding in
   rescaling.
8. Print format: decimal separator, trailing zeros,
   grouping, negative zero.
9. Decimal point literal: syntax, and whether
   literals adapt to Decimal in Decimal contexts
   before the literal exists.
10. `as-string` allocation cost on C64 printing
    loops; `print-to` protocol only on measured need.
11. Checked-arithmetic variants for Decimal overflow,
    as library words, if management code asks.

## 9. Risks, and learning from difficulty

Known risks, named in advance:

- **Stage 1 volume.** Signed/2Long touches simulator,
  parser and every backend. Mechanical, but wide;
  the mitigation is simulator-first and per-target
  gates, and the golden corpus watching the unsigned
  world.
- **Stage 2 body verification.** Type-set propagation
  is new machinery; if it grows beyond "propagate
  sets, diagnose where a set must be a single type",
  that growth is a design smell to record, not to
  absorb silently.
- **Stage 3 resolution.** Seeding core signatures
  touches how every reserved word resolves. The
  inventory review and byte-identical golden are the
  safeguards; a golden move here means the inventory
  was wrong, which is itself valuable information.
- **C64/VIC-20 cost.** Decimal may simply be too
  heavy for small layouts; declared refusal by size
  is an acceptable outcome, silent slowness is not.
- **Library ergonomics.** If `!d` everywhere makes
  Decimal code unreadable, the point literal moves
  from open decision to scheduled work, with the
  unreadable example kept as evidence.

### Retrospective (fill in per stage)

When a stage surprises us, add a row before moving
on. The point of this plan is that the design was
careful; the point of this table is to learn where
care was not enough.

| Date | Stage | Surprise / difficulty | Cause | Lesson | Design change |
| --- | --- | --- | --- | --- | --- |
| | | | | | |

## Retrospective (filled per stage)

| stage | surprise | lesson |
|---|---|---|
| 1 integers | signed-wins promotion needed for `a < 0`; comparison enumeration (275 macros) slowed compilation; 6502 runtime loops exceeded branch range | promotion declared; unions collapse enumeration; trampolines for long loops |
| 2 unions | textual expansion before tokenizing keeps every later phase unchanged; Integer must be predefined because includes tokenize after the entry file | expansion is the simplest monomorphisation; registry seeded with Integer |
| 3 overloading | operator token conversion must match both operands and never core-only operands; capture signatures need specificity ordering | core signatures stay authoritative; specific capture beats any |
| 4 Decimal | `mod` is `%` in the vocabulary; print overload loses to core any-capture, as-string protocol in the print grouping is the reliable path; comparison of Decimal expressions (not variables) regroups badly | library over S2Long works on sim/Linux/C64; composite print of Decimal inside a struct still shows RAW descriptor |
| verification (Quinto) | composite as-string print closed by parse-time expansion of `__prin` into ordinary prin/foreach code (descriptor walker untouched, every target inherits it); expression comparisons fixed by bracketing captures in the Decimal library (`[{a}] -> raw`), the same splice boundary core comparisons already used | a protocol leaf belongs in the grouping, not in five runtime walkers; capture splices must be bracketed when a field access follows |
| verification (Quinto) | golden corpus moved on 1363 entries although generated code was unchanged: naked-definition comments for the new runtime bodies, source line numbers in comments after lib/core.cazz grew, gensym label numbering, VCS diagnostics naming SByte/SNumber | asm comments are part of the golden surface; new runtime bodies emit no definition comment (VIC-20 precedent) so type-free programs stay byte-identical where line numbers allow |
| verification (Quinto) | suite caught a real semantic regression the golden could not: Byte dividend div/mod promoted to Number (76, 128, 129, bench-plasma), changing div-by-zero width and breaking Byte assignment | promotion generalization must preserve the historical dividend rule; the suite, not the corpus, is the semantic oracle |
| verification (Quinto) | golden corpus took 2108s at --jobs=2 and OOM-killed at higher parallelism beside other heavy work; compile-pool workers accumulate cache across 1629 entries | one heavy verification at a time is a memory rule, not a courtesy; worker recycling is future work |
