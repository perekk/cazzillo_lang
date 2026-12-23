// Curated Cazzillo Studio catalog.
//
// Entries carry a target ("c64" unless stated) and either a file
// under examples/ or an inline source. Inline sources exist for
// targets that have no examples/ file yet (the Atari VCS demo
// below): the source lives here, in studio/, so the menu can
// offer it without inventing a numbered example. build.mjs
// normalises every entry to { target, file|null, source } and
// smoke.mjs compiles+assembles each with its declared target.
//
// This is intentionally not a dump of examples/. The repository's
// examples double as a regression corpus: most numbered C64 files from
// the zp-register and macro work are compiler fixtures, some programs
// target the simulator or FreeBSD, and a few currently do not compile
// on this branch. The studio menu only lists programs that are useful
// to open, read, edit and run on the C64, and smoke.mjs compiles and
// assembles every entry below with its declared zpRegisters flag.
//
// Excluded on purpose:
// - simulator/FreeBSD/ANSI-terminal programs (24, editor.cazz);
// - regression fixtures for zp registers, macros and hygiene
//   (most of 67-102, except the language-feature examples 85, 86,
//   93, 95, 96, 97, 101 and 102 kept below);
// - benchmarks and allocation reports (67, 77, 78);
// - work in progress / scratch files (entities_in_progress,
//   native_replacement, 98_the_problem, 99);
// - programs that do not currently compile+assemble on zp-registers
//   in either mode: 28, 40, 58 and 60. They can join the menu when
//   they compile again; the smoke gate would reject them today.
//   (Life 30/41 and Caves 52 were in this list: Caves named its
//   tile binders explicitly at the call site, and Life exposed a
//   compiler bug -- a set-word counted as a definition in doMacro,
//   suppressing a parameter's default declaration in the macro
//   expansion program. Both are demos below now; the regression
//   case is example 104, kept out as a fixture.)

export const CATALOG = [
    // Demos: visual or interactive C64 programs.
    { id: "plasma", kind: "demo", title: "Plasma", file: "66_C64_demo.cazz", zpRegisters: true },
    { id: "plasma-pure", kind: "demo", title: "Plasma (pure Cazzillo)", file: "68_C64_plasma_bench.cazz", zpRegisters: true },
    { id: "one-liner", kind: "demo", title: "Famous one-liner maze", file: "44_C64_famous_one_liner.cazz", zpRegisters: true },
    { id: "ball-bounce", kind: "demo", title: "Bouncing ball", file: "45_C64_ball_bounce.cazz", zpRegisters: true },
    { id: "boxes", kind: "demo", title: "Boxes", file: "48_C64_boxes.cazz", zpRegisters: true },
    { id: "caves", kind: "demo", title: "Caves generator", file: "52_C64_caves.cazz", zpRegisters: true },
    { id: "life", kind: "demo", title: "Game of Life", file: "30_C64_life.cazz", zpRegisters: true },
    { id: "life-asm", kind: "demo", title: "Game of Life (inline asm)", file: "41_C64_life_asm.cazz", zpRegisters: true },
    { id: "box", kind: "demo", title: "Box drawing", file: "35_C64_box.cazz", zpRegisters: true },
    { id: "scrolls", kind: "demo", title: "Scrolling", file: "43_C64_scrolls.cazz", zpRegisters: true },
    { id: "hires", kind: "demo", title: "Hi-res graphics", file: "65_C64_hires.cazz", zpRegisters: true },
    { id: "peek-poke", kind: "demo", title: "Peek and poke the screen", file: "13_C64_peekpoke.cazz", zpRegisters: true },
    { id: "asm-screen-fill", kind: "demo", title: "Inline asm screen fill", file: "42_C64_asm_screen_fill.cazz", zpRegisters: true },
    { id: "keyboard", kind: "demo", title: "Keyboard input", file: "11_C64_keyboard.cazz", zpRegisters: true },
    { id: "screen-bytes", kind: "demo", title: "Screen bytes", file: "08_C64_byte.cazz", zpRegisters: true },

    // Atari VCS demos, inline sources (no examples/ file needed;
    // lib/vcs.cazz reaches the browser through the vfs snapshot).
    // The banner is the flagship: one macro call expands at
    // compile time to a complete NTSC frame kernel.
    {
        id: "vcs-banner", kind: "demo", title: "Atari VCS - Banner (experimental)",
        target: "vcs", zpRegisters: true,
        source: `; Atari VCS banner -- experimental target.
; Edit the text (up to 10 chars, A-Z 0-9 space - ! .) and Run:
; the macro renders it into the playfield at compile time.
include "lib/vcs.cazz"

banner "CAZZILLO"
`,
    },
    {
        id: "vcs-pong", kind: "demo", title: "Atari VCS - Pong (experimental)",
        target: "vcs", zpRegisters: true, file: "179_VCS_pong.cazz",
    },
    {
        id: "vcs-snake", kind: "demo", title: "Atari VCS - Snake (experimental)",
        target: "vcs", zpRegisters: true, file: "180_VCS_snake.cazz",
    },
    {
        id: "vcs-plasma", kind: "demo", title: "Atari VCS - Plasma (experimental)",
        target: "vcs", zpRegisters: true, file: "181_VCS_plasma.cazz",
    },
    {
        id: "vcs-breakout", kind: "demo", title: "Atari VCS - Breakout (experimental)",
        target: "vcs", zpRegisters: true, file: "182_VCS_breakout.cazz",
    },
    // Rainbow: the same frame shape written by hand. TIA write
    // registers are zero-page addresses: VSYNC $00, VBLANK $01,
    // WSYNC $02 (any write waits for the end of the scanline),
    // COLUPF $08, COLUBK $09, PF0/PF1/PF2 $0D/$0E/$0F. The frame
    // is the classic NTSC shape: 3 VSYNC lines, 37 VBLANK, 192
    // visible, 30 overscan. One colour step per visible line
    // gives the rainbow; the playfield pattern is fixed stripes.
    // Whether a Cazzillo loop iteration fits a scanline well
    // enough for Stella to keep perfect sync is not verified
    // live yet -- the banner demo above is the cycle-exact one.
    {
        id: "vcs-rainbow", kind: "demo", title: "Atari VCS - Rainbow (experimental)",
        target: "vcs", zpRegisters: true,
        source: `; Atari VCS rainbow -- experimental target.
; TIA registers: VSYNC $00, VBLANK $01, WSYNC $02,
; COLUPF $08, COLUBK $09, PF0 $0D, PF1 $0E, PF2 $0F.
include "lib/vcs.cazz"

'frame 0 !<
while true [
  'line 0
  poke VSYNC 2 !<                    ; VSYNC on
  while line < 3 [poke WSYNC 0 !< line: line + 1]
  poke VSYNC 0 !<                    ; VSYNC off
  poke VBLANK 2 !<                    ; VBLANK on
  while line < 40 [poke WSYNC 0 !< line: line + 1]
  poke PF0 240 !<                 ; PF0 stripes
  poke PF1 15 !<                  ; PF1
  poke PF2 240 !<                 ; PF2
  poke VBLANK 0 !<                    ; VBLANK off, picture starts
  while line < 232 [
    bg-color frame + line               ; one hue step per line
    playfield-color frame + line + 128  ; opposite hue
    poke WSYNC 0 !<                  ; WSYNC
    line: line + 1
  ]
  poke VBLANK 2 !<                    ; overscan blanking
  while line < 262 [poke WSYNC 0 !< line: line + 1]
  frame: [frame + 1] !<
]
`,
    },

    // Examples: a reading tour of the language.
    { id: "sum", kind: "example", title: "01 - First sums and emit", file: "01_sum.cazz", zpRegisters: true },
    { id: "vars", kind: "example", title: "02 - Variables", file: "02_vars.cazz", zpRegisters: true },
    { id: "compare", kind: "example", title: "03 - Comparisons", file: "03_compare.cazz", zpRegisters: true },
    { id: "if", kind: "example", title: "04 - If and either", file: "04_if.cazz", zpRegisters: true },
    { id: "string", kind: "example", title: "05 - Strings", file: "05_string.cazz", zpRegisters: true },
    { id: "while", kind: "example", title: "06 - While loops", file: "06_while.cazz", zpRegisters: true },
    { id: "context", kind: "example", title: "07 - Lexical contexts", file: "07_context.cazz", zpRegisters: true },
    { id: "muldiv", kind: "example", title: "12 - Multiplication table", file: "12_muldiv.cazz", zpRegisters: true },
    { id: "string-join", kind: "example", title: "14 - Building strings", file: "14_string_join.cazz", zpRegisters: true },
    { id: "macro", kind: "example", title: "16 - First macros", file: "16_C64_macro.cazz", zpRegisters: true },
    { id: "loop-macro", kind: "example", title: "17 - Defining loop", file: "17_loop.cazz", zpRegisters: true },
    { id: "functions-2", kind: "example", title: "19 - Typed functions", file: "19_func2.cazz", zpRegisters: true },
    { id: "functions-3", kind: "example", title: "20 - Small functions", file: "20_func3.cazz", zpRegisters: true },
    { id: "functions-4", kind: "example", title: "21 - Functions and strings", file: "21_func4.cazz", zpRegisters: true },
    { id: "struct", kind: "example", title: "25 - Structs", file: "25_struct.cazz", zpRegisters: true },
    { id: "struct-accessor", kind: "example", title: "26 - Struct accessors", file: "26_struct_accessor.cazz", zpRegisters: true },
    { id: "struct-in-struct", kind: "example", title: "27 - Nested structs", file: "27_struct_in_struct.cazz", zpRegisters: true },
    { id: "array-literal", kind: "example", title: "29 - Array literals", file: "29_array_literal.cazz", zpRegisters: true },
    { id: "triangle", kind: "example", title: "32 - Triangle", file: "32_triangle.cazz", zpRegisters: true },
    { id: "n-queens", kind: "example", title: "33 - N-Queens", file: "33_n_queens.cazz", zpRegisters: true },
    { id: "macro-params", kind: "example", title: "36 - Macro parameters", file: "36_macro_with_params.cazz", zpRegisters: true },
    { id: "better-loop", kind: "example", title: "37 - A better loop macro", file: "37_better_loop_maybe.cazz", zpRegisters: true },
    { id: "logical", kind: "example", title: "38 - Logical operators", file: "38_logical_operators.cazz", zpRegisters: true },
    { id: "hex", kind: "example", title: "46 - Hex printing", file: "46_hex.cazz", zpRegisters: true },
    { id: "macro-mul", kind: "example", title: "50 - Multiplication as macro", file: "50_macro_mul_as_sum.cazz", zpRegisters: true },
    { id: "polymorph", kind: "example", title: "54 - Macro/function polymorphism", file: "54_macro_and_fun_polymorph.cazz", zpRegisters: true },
    { id: "macro-galore", kind: "example", title: "62 - Macros galore", file: "62_C64_macro_galore.cazz", zpRegisters: true },
    { id: "foreach", kind: "example", title: "85 - Foreach binders", file: "85_C64_zp_foreach.cazz", zpRegisters: true },
    { id: "forval", kind: "example", title: "86 - Forval", file: "86_C64_zp_forval.cazz", zpRegisters: true },
    { id: "either-macro", kind: "example", title: "93 - Either as a macro", file: "93_C64_macro_either.cazz", zpRegisters: true },
    { id: "gensym", kind: "example", title: "95 - Gensym temporaries", file: "95_C64_macro_gensym.cazz", zpRegisters: true },
    { id: "comparisons-macro", kind: "example", title: "96 - Comparisons as macros", file: "96_C64_macro_comparisons.cazz", zpRegisters: true },
    { id: "composite-capture", kind: "example", title: "97 - Composite macro capture", file: "97_C64_macro_composite_capture.cazz", zpRegisters: true },
    { id: "macro-hygiene", kind: "example", title: "101 - Macro hygiene", file: "101_C64_macro_hygiene.cazz", zpRegisters: true },
    { id: "macro-splice", kind: "example", title: "102 - Structural splice", file: "102_C64_macro_splice_phase3.cazz", zpRegisters: true },
    { id: "macro-clamp", kind: "example", title: "103 - Clamp macro, typed capture", file: "103_C64_macro_clamp.cazz", zpRegisters: true },
];
