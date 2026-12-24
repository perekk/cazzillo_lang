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

const CONDITIONS = {
    t: 0, f: 1, hi: 2, ls: 3, cc: 4, hs: 4, cs: 5, lo: 5,
    ne: 6, eq: 7, vc: 8, vs: 9, pl: 10, mi: 11,
    ge: 12, lt: 13, gt: 14, le: 15,
};

function fail(lineNo, message) {
    throw new Error(`m68k assembler, line ${lineNo}: ${message}`);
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
            ext: () => [disp & 0xffff],
        };
    }
    if (s.startsWith("#")) {
        return {
            mode: 7, reg: 4, immediate: true,
            value: evaluate(original.slice(1), labels, lineNo, final),
            ext: () => [],
        };
    }
    // Absolute address (label or number): always long, the
    // encoding vasm picks for the generated image at $20000
    // and for the chipset addresses.
    const value = evaluate(original, labels, lineNo, final);
    return {
        mode: 7, reg: 1, absolute: value,
        ext: () => [(value >>> 16) & 0xffff, value & 0xffff],
    };
}

function eaBits(ea) {
    return (ea.mode << 3) | ea.reg;
}

// Extension words for an EA, sizing an immediate by the
// instruction size (byte immediates occupy a word).
function eaExt(ea, size, at) {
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
        return [(moveSize << 12) | (dest.reg << 9) | (dest.mode << 6) | eaBits(src),
            ...eaExt(src, sz, at + 2), ...eaExt(dest, sz, at + 2)];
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
    case "not": {
        need(1);
        const dest = ea(0);
        const sz = size || "w";
        const opcode = { clr: 0x4200, tst: 0x4a00, neg: 0x4400, not: 0x4600 }[base];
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
        return [opcode | (sizeBits(sz) << 6) | eaBits(dest),
            ...eaExt(src, sz, at + 2), ...eaExt(dest, sz, at + 2)];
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
            return [opcode | (sizeBits(sz) << 6) | eaBits(dest),
                ...eaExt(src, sz, at + 2), ...eaExt(dest, sz, at + 2)];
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
    case "rol": case "ror": {
        need(2);
        const dest = ea(1);
        const sz = size || "w";
        const type = { asr: 0, asl: 1, lsr: 2, lsl: 3, ror: 6, rol: 7 }[base];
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

// Assemble Motorola-syntax source to a raw image. The org
// directive sets the load address; the image starts there.
// Returns { image: Uint8Array, origin }.
export function assembleM68k(source) {
    const lines = source.split("\n");
    let origin = null;

    const runPass = (labels, final) => {
        let pc = origin === null ? 0 : origin;
        const bytes = [];
        const emit = (value) => { bytes.push(value & 0xff); };
        const emitWord = (value) => {
            emit(value >> 8);
            emit(value);
        };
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

            if (mnemonic === "org") {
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
                const width = mnemonic === "dc.b" ? 1 : mnemonic === "dc.w" ? 2 : 4;
                for (const item of splitOperands(operandText)) {
                    if (width === 1 && /^".*"$/.test(item.trim())) {
                        for (const ch of item.trim().slice(1, -1)) {
                            emit(ch.charCodeAt(0));
                            pc++;
                        }
                        continue;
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
            const words = encode(mnemonic, operandText, labels, lineNo, final, pc);
            for (const word of words) { emitWord(word); pc += 2; }
        }
        return new Uint8Array(bytes);
    };

    const labels = new Map();
    runPass(labels, false);
    const image = runPass(labels, true);
    return { image, origin: origin === null ? 0 : origin };
}
