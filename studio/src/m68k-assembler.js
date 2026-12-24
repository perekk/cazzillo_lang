// A small Motorola 68000 assembler for the studio worker.
//
// The desktop pipeline assembles the Amiga backend's output
// with vasmm68k_mot; the browser has no vasm, so Run needs an
// assembler of its own. This one covers the instruction
// forms the m68k backend and lib/amiga.cazz actually emit
// (measured over every example that compiles for Amiga:
// move/movea/moveq/movem, lea, the add/sub/and/or/eor/cmp
// families, shifts, btst, branches, dbra, link/unlk, swap,
// seq/sne, not, addx, mulu.w, org/cnop/dc/ds) plus the
// obvious neighbours a hand-written naked asm body might
// use (pea, neg, ext, bsr, the other conditions, divu/divs,
// muls, asl/asr/rol/ror, bset/bclr/bchg). Anything else is a
// clear error naming the line, never a silent misassembly:
// the .asm download plus desktop vasm remain the full path.
//
// Encodings are fixed-size by construction (absolute
// addresses always long, a branch without .s always word
// displacement), so two passes suffice: pass 1 assigns label
// addresses, pass 2 emits bytes. The result is not
// byte-identical to vasmm68k_mot (which optimises to
// PC-relative addressing and short branches); it is meant
// to be semantically identical. The development check
// assembled all 158 examples that compile for Amiga and
// booted the demo image in the PUAE core; the smoke gate
// validates the demo ADF's bootblock and checksum.
//
// AmigaDOS mode (assembleM68kHunk below) assembles the
// same instruction subset from the backend's three vasm
// sections (CODE, DATA, BSS) into a relocatable HUNK
// executable: every absolute label reference becomes a
// RELOC32 entry, the browser counterpart of
// vasm -Fhunkexe -kick1hunks. Section bases are encoded
// in the label values during assembly (CODE at 0, DATA
// at $10000000, BSS at $20000000) so a reference knows
// which hunk it points into; the emitted longword holds
// the offset inside that hunk, as LoadSeg expects.

const CONDITIONS = {
    t: 0, f: 1, hi: 2, ls: 3, cc: 4, hs: 4, cs: 5, lo: 5,
    ne: 6, eq: 7, vc: 8, vs: 9, pl: 10, mi: 11,
    ge: 12, lt: 13, gt: 14, le: 15,
};

function fail(lineNo, message) {
    throw new Error(`m68k assembler, line ${lineNo}: ${message}`);
}

// HUNK assembly only: while the final pass emits, every
// absolute/immediate label reference records a RELOC32
// candidate here ({ label, at }, at = offset of the
// extension longword inside its section). Null in the
// bare-metal raw-image assembly, where label values are
// final addresses and nothing relocates.
let relocSink = null;

// The label an operand text references, if any: a bare
// label or label +/- number, optionally immediate (#).
function referencedLabel(text, labels) {
    const match = text.trim().replace(/^#/, "")
        .match(/^([A-Za-z_.$][\w.$]*)(?:\s*[+-]\s*.+)?$/);
    return match && labels.has(match[1]) ? match[1] : null;
}

// Split an operand list on top-level commas (parentheses and
// quoted characters protect their commas).
function splitOperands(text) {
    const parts = [];
    let depth = 0;
    let quoted = false;
    let current = "";
    for (const ch of text) {
        if (ch === "'") quoted = !quoted;
        if (!quoted && ch === "(") depth++;
        if (!quoted && ch === ")") depth--;
        if (ch === "," && depth === 0 && !quoted) {
            parts.push(current.trim());
            current = "";
        } else {
            current += ch;
        }
    }
    if (current.trim() !== "") parts.push(current.trim());
    return parts;
}

// Strip a ; comment, respecting quoted characters/strings.
function stripComment(line) {
    let quoted = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quoted) {
            if (ch === quoted) quoted = null;
        } else if (ch === "'" || ch === '"') {
            quoted = ch;
        } else if (ch === ";") {
            return line.slice(0, i);
        }
    }
    return line;
}

// Evaluate an expression: a number (decimal, $hex, 0xhex,
// %binary, 'c'), a label, or label/number +/- number.
// Unknown labels evaluate to 0 in pass 1 (sizes never depend
// on them) and are an error in pass 2.
function evaluate(text, labels, lineNo, final) {
    const s = text.trim();
    const match = s.match(/^(.+?)([+-])(.+)$/);
    if (match && !/^[+-]/.test(s.slice(1)) && match[1].trim() !== "") {
        const left = evaluate(match[1], labels, lineNo, final);
        const right = evaluate(match[3], labels, lineNo, final);
        return match[2] === "+" ? left + right : left - right;
    }
    if (/^-?\d+$/.test(s)) return parseInt(s, 10);
    if (/^\$[0-9a-fA-F]+$/.test(s)) return parseInt(s.slice(1), 16);
    if (/^0x[0-9a-fA-F]+$/i.test(s)) return parseInt(s.slice(2), 16);
    if (/^%[01]+$/.test(s)) return parseInt(s.slice(1), 2);
    if (/^'.'$/.test(s)) return s.charCodeAt(1);
    if (/^[A-Za-z_.$][\w.$]*$/.test(s)) {
        if (labels.has(s)) return labels.get(s);
        if (final) fail(lineNo, `unknown label '${s}'`);
        return 0;
    }
    fail(lineNo, `cannot parse expression '${text}'`);
}

// Parse one effective-address operand into { mode, reg, ext }
// where ext is a function of the instruction address (for
// PC-relative forms) returning extension words. Immediate
// operands carry their value for the caller to size.
function parseEA(text, labels, lineNo, final) {
    const s = text.trim().toLowerCase();
    const original = text.trim();
    let m;
    if ((m = s.match(/^d([0-7])$/))) return { mode: 0, reg: +m[1], ext: () => [] };
    if ((m = s.match(/^(?:a([0-7])|sp)$/))) {
        return { mode: 1, reg: m[1] === undefined ? 7 : +m[1], ext: () => [] };
    }
    if ((m = s.match(/^\((?:a([0-7])|sp)\)$/))) {
        return { mode: 2, reg: m[1] === undefined ? 7 : +m[1], ext: () => [] };
    }
    if ((m = s.match(/^\((?:a([0-7])|sp)\)\+$/))) {
        return { mode: 3, reg: m[1] === undefined ? 7 : +m[1], ext: () => [] };
    }
    if ((m = s.match(/^-\((?:a([0-7])|sp)\)$/))) {
        return { mode: 4, reg: m[1] === undefined ? 7 : +m[1], ext: () => [] };
    }
    // d(An), d(An,Xn.w/l), d(pc), d(pc,Xn.w/l); d may be empty.
    if ((m = original.match(/^(.*?)\(\s*(a[0-7]|sp|pc)\s*(?:,\s*([da][0-7])(?:\.([wl]))?\s*)?\)$/i))) {
        const dispText = m[1].trim();
        const base = m[2].toLowerCase();
        const index = m[3] ? m[3].toLowerCase() : null;
        const disp = dispText === "" ? 0 : evaluate(dispText, labels, lineNo, final);
        if (index) {
            const indexReg = (index[0] === "a" ? 8 : 0) + (+index[1]);
            const brief = (indexReg << 12) |
                ((m[4] && m[4].toLowerCase() === "l" ? 1 : 0) << 11) |
                (disp & 0xff);
            if (base === "pc") {
                return { mode: 7, reg: 3, ext: (at) => [
                    (indexReg << 12) |
                    ((m[4] && m[4].toLowerCase() === "l" ? 1 : 0) << 11) |
                    ((disp - at) & 0xff),
                ] };
            }
            return {
                mode: 6,
                reg: base === "sp" ? 7 : +base[1],
                ext: () => [brief],
            };
        }
        if (base === "pc") {
            return { mode: 7, reg: 2, ext: (at) => [(disp - at) & 0xffff] };
        }
        return {
            mode: 5,
            reg: base === "sp" ? 7 : +base[1],
            disp, lineNo,
            ext: () => [disp & 0xffff],
        };
    }
    // Absolute short (ExecBase at $4.w in the DOS
    // startup): mode 7 reg 0, one extension word.
    if ((m = s.match(/^(\$[0-9a-f]+|\d+)\.w$/))) {
        const value = evaluate(m[1], labels, lineNo, final);
        return { mode: 7, reg: 0, ext: () => [value & 0xffff] };
    }
    if (s.startsWith("#")) {
        return {
            mode: 7, reg: 4, immediate: true, lineNo,
            relocLabel: referencedLabel(original, labels),
            value: evaluate(original.slice(1), labels, lineNo, final),
            ext: () => [],
        };
    }
    // Absolute address (label or number): always long, the
    // encoding vasm picks for the generated image at $20000
    // and for the chipset addresses.
    const value = evaluate(original, labels, lineNo, final);
    return {
        mode: 7, reg: 1, absolute: value, lineNo,
        relocLabel: referencedLabel(original, labels),
        ext: () => [(value >>> 16) & 0xffff, value & 0xffff],
    };
}

function eaBits(ea) {
    return (ea.mode << 3) | ea.reg;
}

// Extension words for an EA, sizing an immediate by the
// instruction size (byte immediates occupy a word).
function eaExt(ea, size, at) {
    if (relocSink && ea.relocLabel) {
        // A label reference in a HUNK must travel as a
        // relocatable longword; a word/byte form cannot
        // hold the load address LoadSeg adds.
        if (ea.immediate && size !== "l") {
            fail(ea.lineNo,
                `label '${ea.relocLabel}' used as a .${size} immediate in a HUNK executable`);
        }
        relocSink.push({ label: ea.relocLabel, at });
    }
    if (ea.mode === 5 && (ea.disp < -32768 || ea.disp > 32767)) {
        fail(ea.lineNo ?? 0,
            `displacement ${ea.disp} does not fit the word displacement form`);
    }
    if (ea.immediate) {
        if (size === "l") {
            return [(ea.value >>> 16) & 0xffff, ea.value & 0xffff];
        }
        return [ea.value & 0xffff];
    }
    return ea.ext(at);
}

function sizeBits(size) {
    return size === "b" ? 0 : size === "w" ? 1 : 2;
}

// Encode one instruction to an array of words. `at` is the
// address of the first word (for branches and PC-relative).
function encode(mnemonic, operandText, labels, lineNo, final, at) {
    const dot = mnemonic.indexOf(".");
    const base = dot >= 0 ? mnemonic.slice(0, dot) : mnemonic;
    const suffix = dot >= 0 ? mnemonic.slice(dot + 1) : null;
    const size = suffix === "b" || suffix === "w" || suffix === "l"
        ? suffix : null;
    const operands = operandText ? splitOperands(operandText) : [];
    const ea = (i) => parseEA(operands[i], labels, lineNo, final);
    const need = (count) => {
        if (operands.length !== count) {
            fail(lineNo, `'${mnemonic}' takes ${count} operand(s), got '${operandText}'`);
        }
    };

    // Branches: bra/bsr/b<cond>, .s byte or word displacement.
    const branchCond = base === "bra" ? 0
        : base === "bsr" ? 1
        : base.startsWith("b") && base.slice(1) in CONDITIONS
            ? CONDITIONS[base.slice(1)] : null;
    if (branchCond !== null && base !== "btst" && base !== "bset" &&
        base !== "bclr" && base !== "bchg") {
        need(1);
        const target = evaluate(operands[0], labels, lineNo, final);
        const disp = target - (at + 2);
        if (suffix === "s") {
            if (final && (disp === 0 || disp < -128 || disp > 127)) {
                fail(lineNo, `short branch to '${operands[0]}' out of range (${disp})`);
            }
            return [0x6000 | (branchCond << 8) | (disp & 0xff)];
        }
        if (final && (disp < -32768 || disp > 32767)) {
            fail(lineNo, `branch to '${operands[0]}' out of range (${disp})`);
        }
        return [0x6000 | (branchCond << 8), disp & 0xffff];
    }
    // dbra / db<cond> Dn,label
    if (base === "dbra" || (base.startsWith("db") && base.slice(2) in CONDITIONS)) {
        need(2);
        const cond = base === "dbra" ? 1 : CONDITIONS[base.slice(2)];
        const reg = ea(0);
        if (reg.mode !== 0) fail(lineNo, `'${mnemonic}' needs a data register`);
        const target = evaluate(operands[1], labels, lineNo, final);
        return [0x50c8 | (cond << 8) | reg.reg, (target - (at + 2)) & 0xffff];
    }
    // s<cond> EA (byte)
    if (base.length > 1 && base[0] === "s" && base.slice(1) in CONDITIONS) {
        need(1);
        const dest = ea(0);
        return [0x50c0 | (CONDITIONS[base.slice(1)] << 8) | eaBits(dest),
            ...eaExt(dest, "b", at + 2)];
    }

    switch (base) {
    case "nop": need(0); return [0x4e71];
    case "rts": need(0); return [0x4e75];
    case "rte": need(0); return [0x4e73];
    case "reset": need(0); return [0x4e70];
    case "swap": {
        need(1);
        const reg = ea(0);
        if (reg.mode !== 0) fail(lineNo, "swap needs a data register");
        return [0x4840 | reg.reg];
    }
    case "ext": {
        need(1);
        const reg = ea(0);
        if (reg.mode !== 0 || (size !== "w" && size !== "l")) {
            fail(lineNo, "ext.w/ext.l needs a data register");
        }
        return [(size === "w" ? 0x4880 : 0x48c0) | reg.reg];
    }
    case "link": {
        need(2);
        const reg = ea(0);
        const disp = evaluate(operands[1].replace(/^#/, ""), labels, lineNo, final);
        if (reg.mode !== 1) fail(lineNo, "link needs an address register");
        return [0x4e50 | reg.reg, disp & 0xffff];
    }
    case "unlk": {
        need(1);
        const reg = ea(0);
        if (reg.mode !== 1) fail(lineNo, "unlk needs an address register");
        return [0x4e58 | reg.reg];
    }
    case "jmp":
    case "jsr": {
        need(1);
        const dest = ea(0);
        return [(base === "jmp" ? 0x4ec0 : 0x4e80) | eaBits(dest),
            ...eaExt(dest, "l", at + 2)];
    }
    case "lea":
    case "pea": {
        const dest = ea(0);
        if (base === "pea") {
            need(1);
            return [0x4840 | eaBits(dest), ...eaExt(dest, "l", at + 2)];
        }
        need(2);
        const reg = ea(1);
        if (reg.mode !== 1) fail(lineNo, "lea needs an address register destination");
        if (dest.mode === 5 && (dest.disp < -32768 || dest.disp > 32767)) {
            // vasm rewrites a wide lea displacement as
            // move/add (the DOS startup's stack top,
            // lea 65536(a0),sp); wrapping the displacement
            // to a word would silently point sp at the
            // stack base instead of its top.
            return [
                0x2000 | (reg.reg << 9) | (1 << 6) | (1 << 3) | dest.reg,
                0xd000 | (reg.reg << 9) | 0x1fc,
                (dest.disp >>> 16) & 0xffff, dest.disp & 0xffff,
            ];
        }
        return [0x41c0 | (reg.reg << 9) | eaBits(dest),
            ...eaExt(dest, "l", at + 2)];
    }
    case "move":
    case "movea": {
        need(2);
        const src = ea(0);
        const dest = ea(1);
        const sz = size || "w";
        if (base === "movea" && dest.mode !== 1) {
            fail(lineNo, "movea needs an address register destination");
        }
        const moveSize = sz === "b" ? 1 : sz === "w" ? 3 : 2;
        const srcExt = eaExt(src, sz, at + 2);
        return [(moveSize << 12) | (dest.reg << 9) | (dest.mode << 6) | eaBits(src),
            ...srcExt, ...eaExt(dest, sz, at + 2 + srcExt.length * 2)];
    }
    case "moveq": {
        need(2);
        const value = evaluate(operands[0].replace(/^#/, ""), labels, lineNo, final);
        const reg = ea(1);
        if (reg.mode !== 0) fail(lineNo, "moveq needs a data register destination");
        if (final && (value < -128 || value > 255)) {
            fail(lineNo, `moveq value ${value} out of range`);
        }
        return [0x7000 | (reg.reg << 9) | (value & 0xff)];
    }
    case "movem": {
        need(2);
        const sz = size || "w";
        const sizeBit = sz === "l" ? 1 : 0;
        const parseList = (text) => {
            let mask = 0;
            for (const part of text.toLowerCase().split("/")) {
                const range = part.trim().match(/^([da])([0-7])(?:-([da])([0-7]))?$/);
                if (!range) fail(lineNo, `bad register list '${text}'`);
                const first = (range[1] === "a" ? 8 : 0) + (+range[2]);
                const last = range[3]
                    ? (range[3] === "a" ? 8 : 0) + (+range[4]) : first;
                for (let r = first; r <= last; r++) mask |= 1 << r;
            }
            return mask;
        };
        const isList = (text) => /^[da][0-7](-[da][0-7])?(\/[da][0-7](-[da][0-7])?)*$/i
            .test(text.trim());
        if (isList(operands[0])) {
            // Register list to memory; predecrement reverses
            // the mask bit order.
            const dest = ea(1);
            let mask = parseList(operands[0]);
            if (dest.mode === 4) {
                let reversed = 0;
                for (let r = 0; r < 16; r++) {
                    if (mask & (1 << r)) reversed |= 1 << (15 - r);
                }
                mask = reversed;
            }
            return [0x4880 | (sizeBit << 6) | eaBits(dest), mask,
                ...eaExt(dest, sz, at + 4)];
        }
        const src = ea(0);
        const mask = parseList(operands[1]);
        return [0x4c80 | (sizeBit << 6) | eaBits(src), mask,
            ...eaExt(src, sz, at + 4)];
    }
    case "clr":
    case "tst":
    case "neg":
    case "negx":
    case "not": {
        need(1);
        const dest = ea(0);
        const sz = size || "w";
        const opcode = { clr: 0x4200, tst: 0x4a00, neg: 0x4400, negx: 0x4000, not: 0x4600 }[base];
        return [opcode | (sizeBits(sz) << 6) | eaBits(dest),
            ...eaExt(dest, sz, at + 2)];
    }
    case "addq":
    case "subq": {
        need(2);
        const value = evaluate(operands[0].replace(/^#/, ""), labels, lineNo, final);
        const dest = ea(1);
        const sz = size || "w";
        if (final && (value < 1 || value > 8)) {
            fail(lineNo, `${base} value ${value} out of range 1-8`);
        }
        return [(base === "addq" ? 0x5000 : 0x5100) |
            ((value & 7) << 9) | (sizeBits(sz) << 6) | eaBits(dest),
            ...eaExt(dest, sz, at + 2)];
    }
    case "addi": case "subi": case "andi": case "ori":
    case "eori": case "cmpi": {
        need(2);
        const src = ea(0);
        const dest = ea(1);
        const sz = size || "w";
        if (!src.immediate) fail(lineNo, `${base} needs an immediate source`);
        const opcode = {
            ori: 0x0000, andi: 0x0200, subi: 0x0400,
            addi: 0x0600, eori: 0x0a00, cmpi: 0x0c00,
        }[base];
        const srcExt = eaExt(src, sz, at + 2);
        return [opcode | (sizeBits(sz) << 6) | eaBits(dest),
            ...srcExt, ...eaExt(dest, sz, at + 2 + srcExt.length * 2)];
    }
    case "add": case "sub": case "and": case "or":
    case "eor": case "cmp":
    case "adda": case "suba": case "cmpa": {
        need(2);
        const src = ea(0);
        const dest = ea(1);
        const sz = size || "w";
        const family = {
            or: 0x8000, sub: 0x9000, cmp: 0xb000, eor: 0xb100,
            and: 0xc000, add: 0xd000,
            suba: 0x9000, cmpa: 0xb000, adda: 0xd000,
        }[base];
        if (base === "adda" || base === "suba" || base === "cmpa") {
            if (dest.mode !== 1) fail(lineNo, `${base} needs an address register`);
            const opmode = sz === "w" ? 3 : 7;
            return [family | (dest.reg << 9) | (opmode << 6) | eaBits(src),
                ...eaExt(src, sz, at + 2)];
        }
        if (src.immediate) {
            // vasm folds add/sub/and/or/eor/cmp #imm,EA into
            // the immediate forms (the prelude's or.b #$80
            // to a CIA register is ori.b in the image).
            const opcode = {
                or: 0x0000, and: 0x0200, sub: 0x0400,
                add: 0x0600, eor: 0x0a00, cmp: 0x0c00,
            }[base];
            const srcExt = eaExt(src, sz, at + 2);
            return [opcode | (sizeBits(sz) << 6) | eaBits(dest),
                ...srcExt, ...eaExt(dest, sz, at + 2 + srcExt.length * 2)];
        }
        if (dest.mode === 0) {
            // EA op Dn -> Dn (eor only has this direction
            // with Dn as source, handled below).
            if (base === "eor") {
                // eor Dn,Dn is the Dn-to-EA direction with a
                // register EA; eor EA,Dn does not exist.
                if (src.mode !== 0) {
                    fail(lineNo, "eor source must be a data register or immediate");
                }
                return [0xb000 | (src.reg << 9) |
                    ((4 + sizeBits(sz)) << 6) | eaBits(dest)];
            }
            return [family | (dest.reg << 9) | (sizeBits(sz) << 6) | eaBits(src),
                ...eaExt(src, sz, at + 2)];
        }
        if (src.mode === 0) {
            // Dn op EA -> EA.
            const opmode = 4 + sizeBits(sz);
            return [(family & 0xf000) | (src.reg << 9) | (opmode << 6) | eaBits(dest),
                ...eaExt(dest, sz, at + 2)];
        }
        fail(lineNo, `'${mnemonic} ${operandText}' needs a data register on one side`);
        break;
    }
    case "addx":
    case "subx": {
        need(2);
        const src = ea(0);
        const dest = ea(1);
        const sz = size || "w";
        const rm = src.mode === 4 && dest.mode === 4 ? 1 : 0;
        if (!rm && (src.mode !== 0 || dest.mode !== 0)) {
            fail(lineNo, `${base} needs Dn,Dn or -(An),-(An)`);
        }
        return [(base === "addx" ? 0xd100 : 0x9100) |
            (dest.reg << 9) | (sizeBits(sz) << 6) | (rm << 3) | src.reg];
    }
    case "mulu": case "muls": case "divu": case "divs": {
        need(2);
        const src = ea(0);
        const dest = ea(1);
        if (dest.mode !== 0) fail(lineNo, `${base} needs a data register destination`);
        const opcode = { divu: 0x80c0, divs: 0x81c0, mulu: 0xc0c0, muls: 0xc1c0 }[base];
        return [opcode | (dest.reg << 9) | eaBits(src),
            ...eaExt(src, "w", at + 2)];
    }
    case "lsl": case "lsr": case "asl": case "asr":
    case "rol": case "ror": case "roxl": case "roxr": {
        need(2);
        const dest = ea(1);
        const sz = size || "w";
        // Shift/rotate type field (bits 4-3): AS 00, LS 01,
        // ROX 10, RO 11; direction is bit 8, i/r bit 5.
        const type = { asr: 0, asl: 0, lsr: 1, lsl: 1,
            roxr: 2, roxl: 2, ror: 3, rol: 3 }[base];
        const direction = base.endsWith("l") ? 1 : 0;
        if (dest.mode !== 0) {
            // Memory shift: word only, one bit.
            return [0xe0c0 | (type << 9) | (direction << 8) | eaBits(dest),
                ...eaExt(dest, "w", at + 2)];
        }
        if (operands[0].trim().startsWith("#")) {
            const count = evaluate(operands[0].trim().slice(1), labels, lineNo, final);
            if (final && (count < 1 || count > 8)) {
                fail(lineNo, `shift count ${count} out of range 1-8`);
            }
            return [0xe000 | ((count & 7) << 9) | (direction << 8) |
                (sizeBits(sz) << 6) | (0 << 5) | (type << 3) | dest.reg];
        }
        const src = ea(0);
        if (src.mode !== 0) fail(lineNo, `${base} count must be #n or Dn`);
        return [0xe000 | (src.reg << 9) | (direction << 8) |
            (sizeBits(sz) << 6) | (1 << 5) | (type << 3) | dest.reg];
    }
    case "btst": case "bset": case "bclr": case "bchg": {
        need(2);
        const dest = ea(1);
        const op = { btst: 0, bchg: 1, bclr: 2, bset: 3 }[base];
        if (operands[0].trim().startsWith("#")) {
            const bit = evaluate(operands[0].trim().slice(1), labels, lineNo, final);
            return [0x0800 | (op << 6) | eaBits(dest), bit & 0xff,
                ...eaExt(dest, "b", at + 4)];
        }
        const src = ea(0);
        if (src.mode !== 0) fail(lineNo, `${base} bit must be #n or Dn`);
        return [0x0100 | (src.reg << 9) | (op << 6) | eaBits(dest),
            ...eaExt(dest, "b", at + 2)];
    }
    case "exg": {
        need(2);
        const a = ea(0);
        const b = ea(1);
        const opmode = a.mode === 0 && b.mode === 0 ? 0x08
            : a.mode === 1 && b.mode === 1 ? 0x09 : 0x11;
        return [0xc100 | (a.reg << 9) | (opmode << 3) | b.reg];
    }
    default:
        fail(lineNo, `unsupported instruction '${mnemonic}' ` +
            "(the studio assembler covers the forms the Amiga backend emits; " +
            "assemble the .asm download with vasmm68k_mot for the rest)");
    }
}

// Section bases for HUNK assembly (see the header): a
// label value is base + offset, so the section a
// reference points into is recoverable from the value.
const HUNK_SECTIONS = [
    { name: "CODE", base: 0x00000000, kind: 0x3e9 },
    { name: "DATA", base: 0x10000000, kind: 0x3ea },
    { name: "BSS", base: 0x20000000, kind: 0x3eb },
];

// Assemble Motorola-syntax source. Without hunkMode the
// result is one raw image at the org address (the
// bare-metal ADF payload). With hunkMode the source's
// section directives split it into CODE/DATA/BSS byte
// arrays and the final pass collects RELOC32 candidates.
// Returns { image, origin } or { sections, relocs,
// labels } where relocs carry their source section.
function assemble(source, hunkMode) {
    const lines = source.split("\n");
    let origin = null;

    const runPass = (labels, final) => {
        const sections = HUNK_SECTIONS.map((section) => ({
            ...section, bytes: [],
        }));
        let current = sections[0];
        let pc = hunkMode ? current.base
            : origin === null ? 0 : origin;
        const bytes = () => hunkMode ? current.bytes : sections[0].bytes;
        const emit = (value) => { bytes().push(value & 0xff); };
        const emitWord = (value) => {
            emit(value >> 8);
            emit(value);
        };
        const relocs = [];
        relocSink = hunkMode && final ? [] : null;
        try {
            for (let i = 0; i < lines.length; i++) {
                const lineNo = i + 1;
                let text = stripComment(lines[i]).trim();
                if (text === "") continue;
                // Label definitions, possibly followed by code.
                let labelMatch;
                while ((labelMatch = text.match(/^([A-Za-z_.$][\w.$]*):\s*(.*)$/))) {
                    if (!final) {
                        if (labels.has(labelMatch[1])) {
                            fail(lineNo, `duplicate label '${labelMatch[1]}'`);
                        }
                        labels.set(labelMatch[1], pc);
                    }
                    text = labelMatch[2].trim();
                    if (text === "") break;
                }
                if (text === "") continue;
                const splitAt = text.search(/[\s\t]/);
                const mnemonic = (splitAt < 0 ? text : text.slice(0, splitAt)).toLowerCase();
                const operandText = splitAt < 0 ? "" : text.slice(splitAt).trim();

                if (mnemonic === "section") {
                    if (!hunkMode) {
                        fail(lineNo, "section directive outside AmigaDOS mode");
                    }
                    const type = (splitOperands(operandText)[1] || "")
                        .trim().toUpperCase();
                    const next = sections.find((s) => s.name === type);
                    if (!next) {
                        fail(lineNo, `unknown section type '${type}' (CODE, DATA or BSS)`);
                    }
                    current = next;
                    pc = current.base + current.bytes.length;
                    continue;
                }
                if (mnemonic === "org") {
                    if (hunkMode) {
                        fail(lineNo, "org directive in a HUNK executable");
                    }
                    const address = evaluate(operandText, labels, lineNo, final);
                    if (origin === null) {
                        origin = address;
                        pc = address;
                    } else if (address > pc) {
                        // Forward org pads with zeros.
                        while (pc < address) { emit(0); pc++; }
                    } else if (address !== pc) {
                        fail(lineNo, `org $${address.toString(16)} goes backwards`);
                    }
                    continue;
                }
                if (mnemonic === "even") {
                    if (pc % 2) { emit(0); pc++; }
                    continue;
                }
                if (mnemonic === "cnop") {
                    const [offsetText, alignText] = splitOperands(operandText);
                    const offset = evaluate(offsetText, labels, lineNo, final);
                    const align = evaluate(alignText, labels, lineNo, final);
                    while ((pc + offset) % align !== 0) { emit(0); pc++; }
                    continue;
                }
                if (mnemonic === "dc.b" || mnemonic === "dc.w" || mnemonic === "dc.l") {
                    if (hunkMode && current.name === "BSS") {
                        fail(lineNo, "dc directive in the BSS section");
                    }
                    const width = mnemonic === "dc.b" ? 1 : mnemonic === "dc.w" ? 2 : 4;
                    for (const item of splitOperands(operandText)) {
                        if (width === 1 && /^".*"$/.test(item.trim())) {
                            for (const ch of item.trim().slice(1, -1)) {
                                emit(ch.charCodeAt(0));
                                pc++;
                            }
                            continue;
                        }
                        if (hunkMode && final && width === 4) {
                            const label = referencedLabel(item, labels);
                            if (label) {
                                relocs.push({
                                    label,
                                    at: pc - current.base,
                                    section: current.name,
                                });
                            }
                        }
                        const value = evaluate(item, labels, lineNo, final);
                        for (let b = width - 1; b >= 0; b--) {
                            emit(value >> (b * 8));
                            pc++;
                        }
                    }
                    continue;
                }
                if (mnemonic === "ds.b" || mnemonic === "ds.w" || mnemonic === "ds.l") {
                    const width = mnemonic === "ds.b" ? 1 : mnemonic === "ds.w" ? 2 : 4;
                    const count = evaluate(splitOperands(operandText)[0], labels, lineNo, final);
                    for (let n = 0; n < count * width; n++) { emit(0); pc++; }
                    continue;
                }
                if (mnemonic === "end") break;

                if (pc % 2) fail(lineNo, "instruction at an odd address");
                const sinkBefore = relocSink ? relocSink.length : 0;
                const words = encode(mnemonic, operandText, labels, lineNo, final, pc);
                if (relocSink) {
                    // Extension offsets were recorded against
                    // the section base; normalise to offsets
                    // inside the section and tag the source.
                    for (let r = sinkBefore; r < relocSink.length; r++) {
                        relocs.push({
                            label: relocSink[r].label,
                            at: relocSink[r].at - current.base,
                            section: current.name,
                        });
                    }
                    relocSink.length = sinkBefore;
                }
                for (const word of words) { emitWord(word); pc += 2; }
            }
        } finally {
            relocSink = null;
        }
        return { sections, relocs };
    };

    const labels = new Map();
    runPass(labels, false);
    const { sections, relocs } = runPass(labels, true);
    if (!hunkMode) {
        return {
            image: new Uint8Array(sections[0].bytes),
            origin: origin === null ? 0 : origin,
        };
    }
    return { sections, relocs, labels };
}

// Assemble to a raw image. The org directive sets the
// load address; the image starts there.
// Returns { image: Uint8Array, origin }.
export function assembleM68k(source) {
    return assemble(source, false);
}

// Assemble AmigaDOS-mode source (CODE/DATA/BSS sections)
// to a relocatable HUNK executable, the browser
// counterpart of vasm -Fhunkexe -kick1hunks: header with
// the three hunk sizes, then per hunk its block, its
// RELOC32 groups and HUNK_END. The longword at each
// relocation offset holds the offset inside the target
// hunk; LoadSeg adds that hunk's load address.
// Returns { hunk: Uint8Array, relocations, sizes }.
export function assembleM68kHunk(source) {
    const { sections, relocs, labels } = assemble(source, true);
    for (const section of sections) {
        while (section.bytes.length % 4 !== 0) section.bytes.push(0);
    }
    const sectionIndex = (value) => {
        for (let i = sections.length - 1; i >= 0; i--) {
            if (value >= sections[i].base &&
                value < sections[i].base + 0x10000000) return i;
        }
        return 0;
    };
    // Patch each relocated longword from base+offset to
    // the plain offset LoadSeg expects, and group the
    // offsets by source hunk then target hunk.
    const groups = sections.map(() => new Map());
    for (const reloc of relocs) {
        const sourceIndex = sections.findIndex(
            (s) => s.name === reloc.section);
        const targetIndex = sectionIndex(labels.get(reloc.label));
        const bytes = sections[sourceIndex].bytes;
        const value = ((bytes[reloc.at] << 24) |
            (bytes[reloc.at + 1] << 16) |
            (bytes[reloc.at + 2] << 8) |
            bytes[reloc.at + 3]) >>> 0;
        const offset = (value - sections[targetIndex].base) >>> 0;
        bytes[reloc.at] = (offset >>> 24) & 255;
        bytes[reloc.at + 1] = (offset >>> 16) & 255;
        bytes[reloc.at + 2] = (offset >>> 8) & 255;
        bytes[reloc.at + 3] = offset & 255;
        if (!groups[sourceIndex].has(targetIndex)) {
            groups[sourceIndex].set(targetIndex, []);
        }
        groups[sourceIndex].get(targetIndex).push(reloc.at);
    }

    const longs = [];
    const putLong = (value) => longs.push(value >>> 0);
    putLong(0x3f3); // HUNK_HEADER
    putLong(0); // no resident library names
    putLong(sections.length);
    putLong(0); // first hunk
    putLong(sections.length - 1); // last hunk
    for (const section of sections) {
        putLong(section.bytes.length / 4);
    }
    const body = [];
    const flushLongs = () => {
        for (const value of longs.splice(0)) {
            body.push((value >>> 24) & 255, (value >>> 16) & 255,
                (value >>> 8) & 255, value & 255);
        }
    };
    flushLongs(); // the header, before any section bytes
    sections.forEach((section, index) => {
        putLong(section.kind);
        putLong(section.bytes.length / 4);
        flushLongs();
        if (section.name !== "BSS") body.push(...section.bytes);
        const byTarget = groups[index];
        if (byTarget.size > 0) {
            putLong(0x3ec); // HUNK_RELOC32
            for (const target of [...byTarget.keys()].sort()) {
                const offsets = byTarget.get(target).sort((a, b) => a - b);
                putLong(offsets.length);
                putLong(target);
                for (const offset of offsets) putLong(offset);
            }
            putLong(0);
        }
        putLong(0x3f2); // HUNK_END
        flushLongs();
    });
    return {
        hunk: new Uint8Array(body),
        relocations: relocs.length,
        sizes: sections.map((s) => s.bytes.length),
    };
}
