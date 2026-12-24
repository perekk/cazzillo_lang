# VIC-20 backend plan (Giorgio, 2026-12-24)

Authorised by Perekk 2026-12-24 02:02 CET: after the Amiga,
launch the VIC-20 backend too, keeping the ability to define
different memory layouts simulating the different RAM
expansions. Local commits only, no push, no new language
design: port the existing vocabulary/macro/naked/function
infrastructure onto the 6502/zp backend that already serves
the C64 and the VCS. The proof of "almost free" is how little
has to change.

## The machine

MOS 6502 at ~1.02 MHz (NTSC) / 1.108 MHz (PAL), VIC-I
6560/6561 at $9000-$900F (22x23 text, redefinable charset,
16 colours, 3 square voices + noise, no sprites), two 6522
VIAs at $9110/$9120 (joystick, keyboard, timers), character
ROM $8000-$8FFF, BASIC ROM $C000-$DFFF, KERNAL $E000-$FFFF.
RAM is the moving target: 5 KB built in ($0000-$03FF and
$1000-$1FFF), expansion windows at $0400-$0FFF (3K block 0),
$2000-$3FFF / $4000-$5FFF / $6000-$7FFF (8K blocks 1/2/3)
and $A000-$BFFF (block 5, cartridge area). Installing RAM
moves BASIC and the screen so BASIC keeps the largest
contiguous run:

| layout      | BASIC start | screen | colour RAM | contiguous top |
|-------------|-------------|--------|------------|----------------|
| unexpanded  | $1001       | $1E00  | $9600      | $1E00          |
| 3k          | $0401       | $1E00  | $9600      | $1E00          |
| 8k          | $1201       | $1000  | $9400      | $4000          |
| 16k         | $1201       | $1000  | $9400      | $6000          |
| 32k         | $1201       | $1000  | $9400      | $8000          |

(32k = blocks 1+2+3+5; block 5 at $A000 is not contiguous
with the BASIC area, so the program area tops at $8000.
Sources: Tynemouth Software "How the VIC20 Works" table,
Commodore memory maps, VICE `-memory` profiles.)

## Layouts as a declared parameter

`--vic20-ram=unexpanded|3k|8k|16k|32k` on the CLI,
`vic20Ram` in compileCazzillo(), a selector in Studio.
Default **16k**: the common expanded machine, ~19 KB of
contiguous program area, so typical examples fit; the
unexpanded 5K machine is the historical challenge but would
refuse most of the corpus by size alone. An unknown layout
name is a clear error naming the five.

A layout moves, coherently:

- program origin (the BASIC stub `10 SYS <entry>` sits at
  the layout's BASIC start, entry right after it);
- screen base and colour RAM base (CLS/EMIT/SCROLL_UP are
  VIC-20 runtime bodies, 22x23, colour RAM scrolled too);
- the reserved top of the contiguous area: absolute
  variable slots (768 bytes) below one data-stack page
  (256 bytes). On the unexpanded/3k layouts the reserved
  block is $1800-$1BFF, leaving $1C00-$1DFF free for the
  classic redefinable charset under the screen; on 8k/16k/
  32k it sits at the top of the expansion;
- the heap guard: code + runtime + strings + BSS + heap
  start must stay below the reserved block, checked by a
  dasm IF/ERR with a message naming the layout, so a
  program that does not fit the chosen expansion fails at
  assembly with the reason, never with silent corruption.
  Slot exhaustion is likewise a compile error naming the
  layout (the assignAddressToLocalWords claim check).

Zero page keeps the C64 map (runtime scratch $70-$7F,
TOS/NOS/R0-R6, hot pool intervals): the VIC-20 KERNAL IRQ
writes the same jiffy/keyboard cells the C64 map already
avoids. The context stack keeps page 3. Print is our own
screen writer (no KERNAL CHROUT), like the C64; the KERNAL
IRQ keeps running, so the jiffy clock at $A0-$A2 backs
time/profile in lib/vic20.cazz exactly as on the C64.

## Stages

0. This plan.
1. Target `vic20` in ast/facade, layout table, CLI flag,
   prog prelude (stub, VIC registers, heap/stack init),
   STACKBASE/slots per layout, runtime VIC-20 screen
   bodies aliased over CLS/EMIT/SCROLL_UP (C64 generated
   code unchanged), first program assembled per layout.
2. lib/vic20.cazz: VIC/VIA registers named, colours,
   border/background, sound voices, joystick, charset
   redefinition helpers, time/profile, gotoxy/cls.
   Demo example (next free number) that shows a real
   VIC-20 (colours, redefined charset, sound) and runs on
   at least two layouts.
3. tests/check_vic20.ts: compile+assemble+run in xvic
   headless, one program per layout, screen-memory
   verification, unknown-layout and too-big errors.
   xvic needs system ROMs the test cache does not carry
   (only C64 ROMs are cached, Debian VICE ships none):
   the harness generates minimal open stub ROMs itself
   (reset + VIA timer IRQ ticking the jiffy clock + a
   generated charset), because Cazzillo programs depend
   on neither BASIC nor KERNAL services; on a real
   machine or a full-ROM xvic the same .prg loads through
   its BASIC stub. Screenshots from the stub-ROM xvic.
4. Studio: VIC-20 target + layout selector, emulator page
   on the EmulatorJS vice_xvic core (libretro core exists;
   CDN presence declared, not assumed), catalog demo.
   Example sweep on the default layout with named refusals.

Golden corpus is not regenerated here (integration does
that); verification is agile: deno check, check_vic20,
targeted C64/VCS checks where shared code moved.

Stop criteria: parser/vocabulary changes beyond the target
hooks, or a language-design question, stop the stage and
get declared instead of smuggled in.
