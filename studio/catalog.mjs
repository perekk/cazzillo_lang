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
// assembles every entry below with its declared flags. An entry
// may declare allowSelfmod: true when it includes a library that
// requires self-modifying code; loading it in the Studio then
// turns the visible allow-selfmod checkbox on (absent means off).
// zpRegisters stays declared per entry for the smoke gate and
// the embedding API, but it is no longer a Studio choice: the
// page and the worker always compile C64/VIC-20/VCS with zp.
//
// AmigaDOS entries are not curated here: build.mjs sweeps
// every examples/*.cazz through the AmigaDOS Run pipeline
// and generates the list (target "amiga", amigaMode "dos")
// from what actually compiles, demo 185 included.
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
    { id: "plasma", kind: "demo", title: "Plasma", file: "c64/66_C64_demo.cazz", zpRegisters: true },
    { id: "plasma-pure", kind: "demo", title: "Plasma (pure Cazzillo)", file: "c64/68_C64_plasma_bench.cazz", zpRegisters: true },
    { id: "one-liner", kind: "demo", title: "Famous one-liner maze", file: "c64/44_C64_famous_one_liner.cazz", zpRegisters: true },
    { id: "ball-bounce", kind: "demo", title: "Bouncing ball", file: "c64/45_C64_ball_bounce.cazz", zpRegisters: true },
    { id: "boxes", kind: "demo", title: "Boxes", file: "c64/48_C64_boxes.cazz", zpRegisters: true },
    { id: "caves", kind: "demo", title: "Caves generator", file: "c64/52_C64_caves.cazz", zpRegisters: true },
    { id: "life", kind: "demo", title: "Game of Life", file: "c64/30_C64_life.cazz", zpRegisters: true },
    { id: "life-asm", kind: "demo", title: "Game of Life (inline asm)", file: "c64/41_C64_life_asm.cazz", zpRegisters: true },
    { id: "box", kind: "demo", title: "Box drawing", file: "c64/35_C64_box.cazz", zpRegisters: true },
    { id: "scrolls", kind: "demo", title: "Scrolling", file: "c64/43_C64_scrolls.cazz", zpRegisters: true },
    { id: "hires", kind: "demo", title: "Hi-res graphics", file: "c64/65_C64_hires.cazz", zpRegisters: true },
    { id: "peek-poke", kind: "demo", title: "Peek and poke the screen", file: "c64/13_C64_peekpoke.cazz", zpRegisters: true },
    { id: "asm-screen-fill", kind: "demo", title: "Inline asm screen fill", file: "c64/42_C64_asm_screen_fill.cazz", zpRegisters: true },
    { id: "keyboard", kind: "demo", title: "Keyboard input", file: "c64/11_C64_keyboard.cazz", zpRegisters: true },
    { id: "screen-bytes", kind: "demo", title: "Screen bytes", file: "c64/08_C64_byte.cazz", zpRegisters: true },

    // Atari VCS demos, inline sources (no examples/ file needed;
    // lib/vcs.cazz reaches the browser through the vfs snapshot).
    // The banner is the flagship: one macro call expands at
    // compile time to a complete NTSC frame kernel.
    {
        id: "vcs-banner", kind: "demo", title: "Atari VCS - Banner (experimental)",
        target: "vcs", zpRegisters: true, file: "vcs/178_VCS_hello.cazz",
    },
    {
        id: "vcs-pong", kind: "demo", title: "Atari VCS - Pong (experimental)",
        target: "vcs", zpRegisters: true, file: "vcs/179_VCS_pong.cazz",
    },
    {
        id: "vcs-snake", kind: "demo", title: "Atari VCS - Snake (experimental)",
        target: "vcs", zpRegisters: true, file: "vcs/180_VCS_snake.cazz",
    },
    {
        id: "vcs-plasma", kind: "demo", title: "Atari VCS - Plasma (experimental)",
        target: "vcs", zpRegisters: true, file: "vcs/181_VCS_plasma.cazz",
    },
    {
        id: "vcs-breakout", kind: "demo", title: "Atari VCS - Breakout (experimental)",
        target: "vcs", zpRegisters: true, file: "vcs/182_VCS_breakout.cazz",
    },
    {
        id: "vic20-demo", kind: "demo", title: "VIC-20 - Charset, colours, sound (3k)",
        target: "vic20", vic20Ram: "3k", zpRegisters: true, file: "vic20/184_VIC20_demo.cazz",
    },
    // Amiga demo: bare-metal A500, booted from the ADF the
    // compiler worker assembles, on the PUAE core's built-in
    // AROS Kickstart replacement (no Kickstart ROM hosted).
    // The m68k backend has no zero-page mode.
    // Sharp PC-1500 demo: example 190, verified in the
    // emulator by tests/check_sharp.ts inside the base
    // machine's honest 1792-byte budget. No zero-page mode.
    {
        id: "sharp-factorial", kind: "demo",
        title: "Sharp PC-1500 - Factorial (190)",
        target: "sharp", zpRegisters: false,
        file: "sharp/190_sharp_pc1500.cazz",
    },
    {
        id: "amiga-raster", kind: "demo", title: "Amiga - Copper rasterbars, sprite, Paula",
        target: "amiga", amigaMode: "bare", zpRegisters: false,
        file: "amiga/183_AMIGA_raster.cazz",
    },
    // Rainbow: one hue step per visible scanline. The band
    // kernel is demo-local asm (a Cazzillo loop iteration is
    // far longer than the 76 cycles of a scanline, so the
    // colour writes must be the tight loop below); frame
    // logic and band contract are the library game form.
    {
        id: "vcs-rainbow", kind: "demo", title: "Atari VCS - Rainbow (experimental)",
        target: "vcs", zpRegisters: true,
        source: `; Atari VCS rainbow -- experimental target.
; One hue step per scanline, playfield stripes in the
; opposite hue, phase advances one step every 12 frames; each hue lasts two scanlines.
include "lib/vcs.cazz"

'phase 0 !<
'frame 0 !<

'rainbow-band :['height Number 'phase Word any
  'rows height - 2
  '[ asm [
       "LDA #240"
       "STA $0D"
       "LDA #15"
       "STA $0E"
       "LDA #240"
       "STA $0F"
       "LDA #0"
       "STA $1B"
       "STA $1C"
       "STA $1F"
       "STA $1D"
       "STA $1E"
       "LDA &{phase}"
       "AND #15"
       "TAX"
       "LDY #{rows}"
       "STA $02"
       "vcs_rainbow_loop@:"
       "STA $02"
       "TXA"
       "ASL"
       "ASL"
       "ASL"
       "ASL"
       "ORA #10"
       "STA $09"
       "EOR #128"
       "STA $08"
       "TYA"
       "AND #1"
       "BNE vcs_rainbow_keep@"
       "INX"
       "vcs_rainbow_keep@:"
       "DEY"
       "BNE vcs_rainbow_loop@"
       "STA $02"
     ] ]
]

game '[
  inc frame
  if frame = 12 [frame: 0 inc-wrap phase 16]
] '[
  rainbow-band 192 phase
]
`,
    },

    // Examples: a reading tour of the language.
    { id: "sum", kind: "example", title: "01 - First sums and emit", file: "core/01_sum.cazz", zpRegisters: true },
    { id: "vars", kind: "example", title: "02 - Variables", file: "core/02_vars.cazz", zpRegisters: true },
    { id: "compare", kind: "example", title: "03 - Comparisons", file: "core/03_compare.cazz", zpRegisters: true },
    { id: "if", kind: "example", title: "04 - If and either", file: "core/04_if.cazz", zpRegisters: true },
    { id: "string", kind: "example", title: "05 - Strings", file: "core/05_string.cazz", zpRegisters: true },
    { id: "while", kind: "example", title: "06 - While loops", file: "core/06_while.cazz", zpRegisters: true },
    { id: "context", kind: "example", title: "07 - Lexical contexts", file: "core/07_context.cazz", zpRegisters: true },
    { id: "muldiv", kind: "example", title: "12 - Multiplication table", file: "core/12_muldiv.cazz", zpRegisters: true },
    { id: "string-join", kind: "example", title: "14 - Building strings", file: "core/14_string_join.cazz", zpRegisters: true },
    { id: "macro", kind: "example", title: "16 - First macros", file: "c64/16_C64_macro.cazz", zpRegisters: true },
    { id: "loop-macro", kind: "example", title: "17 - Defining loop", file: "core/17_loop.cazz", zpRegisters: true },
    { id: "functions-2", kind: "example", title: "19 - Typed functions", file: "core/19_func2.cazz", zpRegisters: true },
    { id: "functions-3", kind: "example", title: "20 - Small functions", file: "core/20_func3.cazz", zpRegisters: true },
    { id: "functions-4", kind: "example", title: "21 - Functions and strings", file: "core/21_func4.cazz", zpRegisters: true },
    { id: "struct", kind: "example", title: "25 - Structs", file: "core/25_struct.cazz", zpRegisters: true },
    { id: "struct-accessor", kind: "example", title: "26 - Struct accessors", file: "core/26_struct_accessor.cazz", zpRegisters: true },
    { id: "struct-in-struct", kind: "example", title: "27 - Nested structs", file: "core/27_struct_in_struct.cazz", zpRegisters: true },
    { id: "array-literal", kind: "example", title: "29 - Array literals", file: "core/29_array_literal.cazz", zpRegisters: true },
    { id: "triangle", kind: "example", title: "32 - Triangle", file: "core/32_triangle.cazz", zpRegisters: true },
    { id: "n-queens", kind: "example", title: "33 - N-Queens", file: "core/33_n_queens.cazz", zpRegisters: true },
    { id: "macro-params", kind: "example", title: "36 - Macro parameters", file: "core/36_macro_with_params.cazz", zpRegisters: true },
    { id: "better-loop", kind: "example", title: "37 - A better loop macro", file: "core/37_better_loop_maybe.cazz", zpRegisters: true },
    { id: "logical", kind: "example", title: "38 - Logical operators", file: "core/38_logical_operators.cazz", zpRegisters: true },
    { id: "hex", kind: "example", title: "46 - Hex printing", file: "c64/46_hex.cazz", zpRegisters: true },
    { id: "macro-mul", kind: "example", title: "50 - Multiplication as macro", file: "core/50_macro_mul_as_sum.cazz", zpRegisters: true },
    { id: "polymorph", kind: "example", title: "54 - Macro/function polymorphism", file: "core/54_macro_and_fun_polymorph.cazz", zpRegisters: true },
    { id: "macro-galore", kind: "example", title: "62 - Macros galore", file: "c64/62_C64_macro_galore.cazz", zpRegisters: true },
    { id: "foreach", kind: "example", title: "85 - Foreach binders", file: "c64/85_C64_zp_foreach.cazz", zpRegisters: true },
    { id: "forval", kind: "example", title: "86 - Forval", file: "c64/86_C64_zp_forval.cazz", zpRegisters: true },
    { id: "either-macro", kind: "example", title: "93 - Either as a macro", file: "core/93_C64_macro_either.cazz", zpRegisters: true },
    { id: "gensym", kind: "example", title: "95 - Gensym temporaries", file: "core/95_C64_macro_gensym.cazz", zpRegisters: true },
    { id: "comparisons-macro", kind: "example", title: "96 - Comparisons as macros", file: "core/96_C64_macro_comparisons.cazz", zpRegisters: true },
    { id: "composite-capture", kind: "example", title: "97 - Composite macro capture", file: "core/97_C64_macro_composite_capture.cazz", zpRegisters: true },
    { id: "macro-hygiene", kind: "example", title: "101 - Macro hygiene", file: "core/101_C64_macro_hygiene.cazz", zpRegisters: true },
    { id: "macro-splice", kind: "example", title: "102 - Structural splice", file: "core/102_C64_macro_splice_phase3.cazz", zpRegisters: true },
    { id: "macro-clamp", kind: "example", title: "103 - Clamp macro, typed capture", file: "core/103_C64_macro_clamp.cazz", zpRegisters: true },
];
