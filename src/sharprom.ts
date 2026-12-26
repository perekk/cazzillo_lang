// Sharp PC-1500 system ROM revisions and the routines
// the compact backend may call in each revision.
//
// A Sharp binary is always a binary for one declared
// ROM revision (Perekk's decision, 2026-12-25): the
// revision is mandatory on the sharp target, compact
// or not, so the dependency is visible in the compile
// command instead of being guessed. A routine enters
// a revision's table only with a contract verified in
// the emulator against that revision's ROM: entry
// address, registers expected, registers destroyed,
// work area touched, and the conditions it needs
// (interrupts, BASIC state). Unverified routines are
// not in the table and are never called.
//
// No ROM bytes live here: addresses and contracts are
// documentation, the ROM itself is the owner's.

export interface SharpRomRoutine {
    // Entry address in the ROM.
    address: number;
    // What the caller puts in registers / memory.
    expects: string;
    // Registers the routine may destroy.
    destroys: string;
    // RAM work area the routine touches.
    workArea: string;
    // Conditions: interrupts, BASIC initialisation, ...
    needs: string;
    // Where the contract comes from, and how it was
    // verified in the emulator.
    source: string;
}

export interface SharpRomRevision {
    name: string;
    // Known checksums of the 16 KB system ROM, for the
    // Studio's loaded-ROM comparison. A loaded ROM that
    // matches none of them is warned about, not refused:
    // other legitimate dumps of the revision may exist.
    sha1: string[];
    crc32: string[];
    routines: Record<string, SharpRomRoutine>;
}

export const SHARP_ROM_REVISIONS: Record<string, SharpRomRevision> = {
    A03: {
        name: "A03",
        sha1: ["4bf748ba4d7c2b7cd7da7f3fdefcdd2e4cd41c4e"],
        crc32: ["d480b50d"],
        // Every routine below was verified empirically
        // in the emulator against this revision's ROM
        // (boot, BASIC-initialised and cold RAM), with
        // interrupts disabled on entry as the backend
        // runs. Contracts and addresses cross-checked
        // against the Calc-U-SDK commented A03
        // disassembly (same ROM MD5) and the Sharp
        // Technical Reference Manual's system
        // subroutine section. Wrapper rule for all of
        // them: most destroy U (the backend data-stack
        // pointer), so preserve it; display and
        // keyboard-wait routines return with interrupts
        // enabled, so RIE immediately after the call.
        routines: {
            LCD_CLR: {
                address: 0xee71,
                expects: "nothing; call as VEJ $FFF2 (1 byte)",
                destroys: "A, U (U=$77FF); X, Y preserved, IE unchanged",
                workArea: "clears LCD $7600-$764D and $7700-$774D; annunciators preserved",
                needs: "nothing; cold-RAM verified",
                source: "Calc-U-SDK A03 disassembly; emulator probe, LCD filled then cleared, annunciators intact",
            },
            CHAR_OUT: {
                address: 0xed4d,
                expects: "A=character, CURSOR_PTR ($7875)=pixel column",
                destroys: "X, U, A; Y preserved; returns IE=1, RIE after",
                workArea: "CURSOR_PTR += 6, wraps to 0 past the last cell; ROM 5x7 font, true lowercase; codes >=$80 depend on KATAFLAGS ($785D)",
                needs: "KATAFLAGS=$FF or characters < $80 only",
                source: "Calc-U-SDK A03; emulator probe, glyphs and cursor advance/wrap observed",
            },
            OUTBUF_2_LCD_1: {
                address: 0xed00,
                expects: "U->text, A=length, CURSOR_PTR; call as VEJ $FF92",
                destroys: "X, A, U (past text); Y preserved; returns IE=1, RIE after; C=1 display full",
                workArea: "CURSOR_PTR += 6*length; truncates at 26 characters",
                needs: "as CHAR_OUT",
                source: "Calc-U-SDK A03; emulator probe, string shown, truncation and C observed",
            },
            CONV_UREG: {
                address: 0xdd2d,
                expects: "U=unsigned 16-bit value, Y->buffer, format byte inline after VEJ $FF10; $40 = unsigned ASCII",
                destroys: "X, U, A; Y advanced past the text; IE unchanged",
                workArea: "AR-X $7A00-$7A0F scratch always destroyed",
                needs: "nothing; cold-RAM verified. Signed formats $E0/$60 are 2-digit fields, never for printing a signed number",
                source: "Calc-U-SDK A03; emulator probe 0..65535 ASCII exact, signed-format trap observed",
            },
            ISKEY_1: {
                address: 0xe41a,
                expects: "A=strobe mask",
                destroys: "UL; X, Y, UH preserved; IE unchanged; A=pressed sense bits, Z=1 none",
                workArea: "LH5811 DDA/OPA programmed by the routine",
                needs: "nothing; cold-RAM verified",
                source: "Calc-U-SDK A03; emulator probe with held keys and masks",
            },
            KEY_2_ASCII: {
                address: 0xe42c,
                expects: "nothing",
                destroys: "UL, X; Y, UH preserved; IE unchanged; C=0 and A=key code, or C=1 and A=0 for no key",
                workArea: "LH5811 left on last scanned line; no debounce",
                needs: "nothing; cold-RAM verified",
                source: "Calc-U-SDK A03; emulator probe, letter/digit/ENTER/SPACE/SHIFT/CL/MODE codes observed",
            },
            WAIT_4_KB: {
                address: 0xe243,
                expects: "hook cell $79D4 != $55 (else jumps to a user routine)",
                destroys: "X, U; Y preserved; returns IE=1, RIE after; A=decoded key code, BREAK gives A=$0E and C=1",
                workArea: "$7B09-$7B0F repeat/auto-off state, SHIFT/SMALL/DEF annunciators; enables interrupts itself, cursor blink, auto power-off",
                needs: "nothing else; cold-RAM verified; SHIFT/SML decode to lowercase",
                source: "Calc-U-SDK A03; emulator probe, decoded keys, SHIFT/SML lowercase, debounce observed",
            },
            BEEP_STD: {
                address: 0xe669,
                expects: "nothing",
                destroys: "A, UL; X, Y, UH preserved; IE unchanged; Z=0 if interrupted by ON/BREAK",
                workArea: "buzzer via LH5811 OPC; BEEP ON/OFF setting is the caller's check",
                needs: "nothing",
                source: "Calc-U-SDK A03; emulator probe, duration and BREAK interruption observed",
            },
            GPRINT_OUT_1: {
                address: 0xedf6,
                expects: "A=column pattern (bit0 top), X=matrix address; call as VEJ $FF88",
                destroys: "A, UH; UL, Y preserved; IE unchanged; X to next column",
                workArea: "LCD nibble pages $74-$77",
                needs: "nothing; no state",
                source: "Calc-U-SDK A03; emulator probe, column patterns observed",
            },
            SYSMSG_3: {
                address: 0xd049,
                expects: "X=source, Y=destination, UL=byte count (0 copies nothing)",
                destroys: "X, Y, UL (UL=$FF after); IE unchanged",
                workArea: "none",
                needs: "nothing; cold-RAM verified",
                source: "Calc-U-SDK A03 disassembly; emulator probe, copies of 0/5/200 bytes exact (2026-12-26)",
            },
            DELU_FROMX: {
                address: 0xd3c4,
                expects: "X=address, U=byte count to zero-fill",
                destroys: "X, U, A; IE unchanged",
                workArea: "none",
                needs: "nothing; cold-RAM verified",
                source: "Calc-U-SDK A03 disassembly; emulator probe, 300 bytes zeroed (2026-12-26)",
            },
            TWOSCOMP: {
                address: 0xdaa8,
                expects: "U=16-bit value",
                destroys: "A; U := -U (two's complement, $8000 stays $8000)",
                workArea: "none",
                needs: "nothing; cold-RAM verified",
                source: "Calc-U-SDK A03 disassembly; emulator probe 1 and $8000 (2026-12-26)",
            },
            MULT_16x16: {
                address: 0xda71,
                expects: "U, Y factors; call as VEJ $FF50",
                destroys: "A, U; X=Y=product; C=1 on 16-bit overflow (result undefined)",
                workArea: "none",
                needs: "nothing",
                source: "Calc-U-SDK A03; emulator probe 300x200 and overflow case",
            },
        },
    },
};

export const SHARP_ROM_NAMES = Object.keys(SHARP_ROM_REVISIONS);

// Resolve the mandatory revision or throw a clear
// error naming what is missing and what is known.
export function sharpRomRevision(name: string | undefined): SharpRomRevision {
    if (name === undefined || name === "") {
        throw new Error(
            "the Sharp PC-1500 target needs a declared system ROM " +
            "revision: pass --sharp-rom=REV (known revisions: " +
            SHARP_ROM_NAMES.join(", ") + "). A Sharp binary is always " +
            "built for one ROM revision, compact or not");
    }
    const revision = SHARP_ROM_REVISIONS[name.toUpperCase()];
    if (revision === undefined) {
        throw new Error(
            `unknown Sharp PC-1500 ROM revision '${name}' ` +
            `(known revisions: ${SHARP_ROM_NAMES.join(", ")})`);
    }
    return revision;
}
