// Internal two-pass LH5801 assembler.
//
// The mnemonic syntax is exactly the one src/disasm.ts emits, so
// assembling a disassembly gives back the same bytes (round-trip,
// covered by tests/asm_test.ts over the whole opcode space). The
// only exceptions are branch offsets of zero, where the forward
// encoding is chosen, and VEJ to an even $FFC0-$FFFE vector, where
// the short 1-byte form wins over the CD+imm form. The FD-prefixed
// NOP-like encodings are spelled DB by the disassembler, so they
// round-trip byte-exact.
//
// This is the piece a future Cazzillo LH5801 backend will use: emit
// a listing for humans, assemble it here to a flat binary, inject
// the binary into the machine (web panel or injectBinary()).
// Written from the public LH5801 documentation and the opcode table
// already in this project; no external assembler code or dependency.
//
// Source syntax:
//   label:  LDA #$42        ; comment
//           STA $4200
//           BRA label
//   ORG $4100               origin (also &4100 BASIC style, 0x4100)
//   DB 1, $FF, "ABC"        bytes / string
//   DW label, $1234         words, big-endian like the CPU fetches
//   DS 16, $00              reserve space (fill byte optional)
//   NAME EQU $4200          constant (also NAME = $4200)
//   END                     optional, stops assembly
// Numbers: decimal, $hex, &hex (BASIC), 0xhex, %binary, 'c' char.
// Expressions: terms joined by + and -, a term is a number, a label
// or $ (current address). No parentheses, no * or /: keep it simple
// and predictable, the compiler backend emits simple forms anyway.
// An "io" suffix selects the FD-prefixed I/O-space variant, exactly
// as the disassembler prints it: LDA (X) io, ANM (X),#$0F io,
// LDA $F00E io, DCA (X) io.

export class AsmError extends Error {
  constructor(public line: number, message: string) {
    super(`riga ${line}: ${message}`);
    this.name = "AsmError";
  }
}

export interface AsmListingLine {
  line: number;
  addr: number;
  bytes: number[];
  text: string;
}

export interface AsmResult {
  /** Address of the first emitted byte. */
  origin: number;
  /** Flat binary from origin to the last emitted byte (gaps = 0). */
  bytes: Uint8Array;
  listing: AsmListingLine[];
  symbols: Map<string, number>;
}

const hex2 = (v: number) => v.toString(16).toUpperCase().padStart(2, "0");
const hex4 = (v: number) => v.toString(16).toUpperCase().padStart(4, "0");

interface Stmt {
  line: number;
  addr: number;
  size: number;
  label?: string;
  mnemonic: string; // upper-case, "" for label-only lines
  operand: string; // raw, comment stripped
  text: string; // original line, trimmed
}

// --- expressions ---------------------------------------------------

function evalExpr(
  expr: string,
  symbols: Map<string, number>,
  pc: number,
  line: number,
  pass: 1 | 2,
): number {
  const s = expr.trim();
  if (!s) throw new AsmError(line, "espressione vuota");
  // label+offset>>8 / label+offset&255: the offset is
  // part of the shifted term, not a separate addend,
  // so it must be recognised before the +/- split.
  const shiftedOffset = s.match(
    /^([A-Za-z_][A-Za-z0-9_]*|\$)\+([0-9]+)(>>|&)([0-9]+)$/);
  if (shiftedOffset) {
    const base = evalTerm(shiftedOffset[1], symbols, pc, line, pass)
      + Number(shiftedOffset[2]);
    return shiftedOffset[3] === ">>"
      ? base >> Number(shiftedOffset[4])
      : base & Number(shiftedOffset[4]);
  }
  // Split on + and - that are not the first character.
  let total = 0;
  let sign = 1;
  let rest = s;
  if (rest.startsWith("+")) rest = rest.slice(1);
  else if (rest.startsWith("-")) { sign = -1; rest = rest.slice(1); }
  while (rest.length) {
    const m = rest.match(/^[^+-]+/);
    if (!m) throw new AsmError(line, `espressione non valida: "${expr}"`);
    const term = m[0].trim();
    total += sign * evalTerm(term, symbols, pc, line, pass);
    rest = rest.slice(m[0].length);
    if (rest.startsWith("+")) { sign = 1; rest = rest.slice(1); }
    else if (rest.startsWith("-")) { sign = -1; rest = rest.slice(1); }
    else if (rest.length) {
      throw new AsmError(line, `espressione non valida: "${expr}"`);
    }
  }
  return total;
}

function evalTerm(
  term: string,
  symbols: Map<string, number>,
  pc: number,
  line: number,
  pass: 1 | 2,
): number {
  if (term === "$" || term === "*") return pc;
  let m: RegExpMatchArray | null;
  if ((m = term.match(/^\$([0-9a-fA-F]+)$/))) return parseInt(m[1], 16);
  if ((m = term.match(/^&([0-9a-fA-F]+)$/))) return parseInt(m[1], 16);
  if ((m = term.match(/^0[xX]([0-9a-fA-F]+)$/))) return parseInt(m[1], 16);
  if ((m = term.match(/^%([01]+)$/))) return parseInt(m[1], 2);
  if ((m = term.match(/^'(.)'$/))) return m[1].charCodeAt(0);
  if (/^\d+$/.test(term)) return parseInt(term, 10);
  // Compiler-backend forms: label>>8 (high byte) and
  // label&255 (low byte) of a label or $ (current address).
  const shifted = term.match(
    /^([A-Za-z_][A-Za-z0-9_]*|\$)(?:\+([0-9]+))?(>>|&)([0-9]+)$/);
  if (shifted) {
    const base = evalTerm(shifted[1], symbols, pc, line, pass)
      + Number(shifted[2] ?? 0);
    return shifted[3] === ">>"
      ? base >> Number(shifted[4])
      : base & Number(shifted[4]);
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(term)) {
    const v = symbols.get(term);
    if (v === undefined) {
      if (pass === 1) return 0; // forward label, resolved in pass 2
      throw new AsmError(line, `etichetta non definita: ${term}`);
    }
    return v;
  }
  throw new AsmError(line, `termine non valido: "${term}"`);
}

function range(
  value: number,
  lo: number,
  hi: number,
  line: number,
  what: string,
): number {
  if (value < lo || value > hi) {
    throw new AsmError(
      line,
      `${what} fuori range: ${value} (ammesso ${lo}..${hi})`,
    );
  }
  return value;
}

const byte = (v: number, line: number, what = "byte") =>
  range(v, -128, 255, line, what) & 0xff;
const word = (v: number, line: number, what = "indirizzo") =>
  range(v, -32768, 0xffff, line, what) & 0xffff;

// --- instruction encoding ------------------------------------------

const REGS = ["X", "Y", "U"];

// Accumulator group ops, low nibble for the (r) form; the rL form is
// one less for SBC/ADC/LDA/CPA. STA is special (rH/rL/(r) only).
const GROUP: Record<string, number> = {
  SBC: 0x1, ADC: 0x3, LDA: 0x5, CPA: 0x7, AND: 0x9, ORA: 0xb,
  DCS: 0xc, EOR: 0xd, BIT: 0xf,
};
const IMM8: Record<string, number> = {
  SBC: 0xb1, ADC: 0xb3, LDA: 0xb5, CPA: 0xb7,
  AND: 0xb9, ORA: 0xbb, EOR: 0xbd, BIT: 0xbf,
};
const ABS16: Record<string, number> = {
  SBC: 0xa1, ADC: 0xa3, LDA: 0xa5, CPA: 0xa7,
  AND: 0xa9, ORA: 0xab, EOR: 0xad, STA: 0xae, BIT: 0xaf,
};
const MEMIMM: Record<string, number> = {
  ANM: 0x9, ORM: 0xb, BIT: 0xd, ADM: 0xf,
};
const BRANCH_FWD: Record<string, number> = {
  BNC: 0x81, BC: 0x83, BNH: 0x85, BH: 0x87,
  BNZ: 0x89, BZ: 0x8b, BNV: 0x8d, BRA: 0x8e, BV: 0x8f,
};
// No-operand instructions, exactly as the disassembler spells them.
const SIMPLE: Record<string, number[]> = {
  "NOP": [0x38], "RTI": [0x8a], "RTN": [0x9a],
  "PV=1": [0xa8], "PV=0": [0xb8], "PU=1": [0xe1], "PU=0": [0xe3],
  "ROR": [0xd1], "SHR": [0xd5], "SHL": [0xd9], "ROL": [0xdb],
  "INA": [0xdd], "DEA": [0xdf], "AEX": [0xf1],
  "LDI (Y)<-(X)+": [0xf5], "CPI (X)+": [0xf7],
  "REC": [0xf9], "SEC": [0xfb],
  "INC XH": [0xfd, 0x40], "DEC XH": [0xfd, 0x42],
  "INC YH": [0xfd, 0x50], "DEC YH": [0xfd, 0x52],
  "INC UH": [0xfd, 0x60], "DEC UH": [0xfd, 0x62],
  "LDX S": [0xfd, 0x48], "LDS X": [0xfd, 0x4e],
  "LDX P": [0xfd, 0x58], "LDY X": [0xfd, 0x5a], "LDP X": [0xfd, 0x5e],
  "LDU X": [0xfd, 0x6a], "BF=0": [0xfd, 0x4c],
  "SIE": [0xfd, 0x81], "RIE": [0xfd, 0xbe],
  "PSH X": [0xfd, 0x88], "PSH Y": [0xfd, 0x98], "PSH U": [0xfd, 0xa8],
  "PSH A": [0xfd, 0xc8], "POP A": [0xfd, 0x8a],
  "LDA T": [0xfd, 0xaa], "HLT": [0xfd, 0xb1], "ITA": [0xfd, 0xba],
  "DP=0": [0xfd, 0xc0], "DP=1": [0xfd, 0xc1],
  "ADR X": [0xfd, 0xca], "ADR Y": [0xfd, 0xda], "ADR U": [0xfd, 0xea],
  "LDTM A": [0xfd, 0xce], "LDTM A+100": [0xfd, 0xde],
  "LDT A": [0xfd, 0xec],
};

interface Encoded {
  size: number;
  encode: (symbols: Map<string, number>, pass: 1 | 2) => number[];
}

/** Split "operand io" / "operand" into [operand, io]. */
function splitIo(operand: string): [string, boolean] {
  const m = operand.match(/^(.*?)\s+io$/i);
  return m ? [m[1].trim(), true] : [operand.trim(), false];
}

function encodeInstruction(stmt: Stmt): Encoded {
  const { line, addr } = stmt;
  const mn = stmt.mnemonic;
  const rawOperand = stmt.operand.trim();
  const [operand, io] = splitIo(rawOperand);
  const opNorm = operand.replace(/\s+/g, "").toUpperCase();
  const fullNorm = (mn + " " + rawOperand).replace(/\s+/g, " ").trim()
    .toUpperCase();

  const fixed = (bytes: number[]): Encoded => ({
    size: bytes.length,
    encode: () => bytes,
  });
  const withImm8 = (prefix: number[], expr: string): Encoded => ({
    size: prefix.length + 1,
    encode: (sym, pass) => [
      ...prefix,
      byte(evalExpr(expr, sym, addr, line, pass), line, "immediato"),
    ],
  });
  const withAddr = (prefix: number[], expr: string): Encoded => ({
    size: prefix.length + 2,
    encode: (sym, pass) => {
      const v = word(evalExpr(expr, sym, addr, line, pass), line);
      return [...prefix, v >> 8, v & 0xff];
    },
  });

  // No-operand forms first (includes PV=1, LDI (Y)<-(X)+, ...).
  if (!io && SIMPLE[fullNorm]) return fixed(SIMPLE[fullNorm]);

  // DCA / DRR / DRL (r) [io]
  let m = opNorm.match(/^\(([XYU])\)$/);
  if ((mn === "DCA" || mn === "DRR" || mn === "DRL") && m) {
    const r = m[1];
    if (mn === "DCA") {
      const base = { X: 0x8c, Y: 0x9c, U: 0xac }[r]!;
      return fixed(io ? [0xfd, base] : [base]);
    }
    if (r !== "X") {
      throw new AsmError(line, `${mn} esiste solo con (X)`);
    }
    const base = mn === "DRR" ? 0xd3 : 0xd7;
    return fixed(io ? [0xfd, base] : [base]);
  }

  // Branches and LOP: operand is the target address.
  if (BRANCH_FWD[mn] !== undefined || mn === "LOP") {
    if (io) throw new AsmError(line, `${mn} non ha variante io`);
    return {
      size: 2,
      encode: (sym, pass) => {
        const target = word(evalExpr(operand, sym, addr, line, pass), line);
        const fwd = (target - (addr + 2)) & 0xffff;
        const back = (addr + 2 - target) & 0xffff;
        if (mn === "LOP") {
          if (pass === 2 && back > 0xff) {
            throw new AsmError(
              line,
              `LOP a $${hex4(target)} fuori range (indietro max 255)`,
            );
          }
          return [0x88, back & 0xff];
        }
        if (fwd <= 0xff) return [BRANCH_FWD[mn], fwd];
        if (back <= 0xff) return [BRANCH_FWD[mn] + 0x10, back];
        if (pass === 1 || allowFarBranches) {
          return [BRANCH_FWD[mn], 0]; // forward/far label
        }
        throw new AsmError(
          line,
          `${mn} a $${hex4(target)} fuori range (max 255 avanti/indietro)`,
        );
      },
    };
  }

  // Vector calls: VEJ $FFxx (even), conditional Vxx $FFxx.
  const VCOND: Record<string, number> = {
    VNC: 0xc1, VC: 0xc3, VNH: 0xc5, VH: 0xc7,
    VNZ: 0xc9, VZ: 0xcb, VV: 0xcf,
  };
  if (mn === "VEJ" || VCOND[mn] !== undefined) {
    if (io) throw new AsmError(line, `${mn} non ha variante io`);
    // VEJ with an even FFxx address is the 1-byte form; VEJ with any
    // other FFxx address is the 2-byte conditional-always form (CD).
    // Size must be known in pass 1: a numeric operand decides, a
    // label operand takes the 2-byte form.
    const numeric = /^(\$|&|0[xX])[0-9a-fA-F]+$/.test(operand.trim()) ||
      /^\d+$/.test(operand.trim());
    const value = numeric
      ? evalExpr(operand, new Map(), addr, line, 1)
      : -1;
    if (mn === "VEJ" && numeric && value >= 0xffc0 && value <= 0xfffe &&
      value % 2 === 0) {
      return fixed([value - 0xff00]);
    }
    const opcode = mn === "VEJ" ? 0xcd : VCOND[mn];
    return {
      size: 2,
      encode: (sym, pass) => {
        const v = word(evalExpr(operand, sym, addr, line, pass), line);
        if (pass === 2 && (v < 0xff00 || v > 0xffff)) {
          throw new AsmError(
            line,
            `${mn} vuole un indirizzo vettore $FF00-$FFFF, non $${hex4(v)}`,
          );
        }
        return [opcode, v & 0xff];
      },
    };
  }

  // JMP / SJP / LDS #addr
  if (mn === "JMP" || mn === "SJP") {
    if (io) throw new AsmError(line, `${mn} non ha variante io`);
    return withAddr([mn === "JMP" ? 0xba : 0xbe], operand);
  }
  if (mn === "LDS" && operand.startsWith("#")) {
    if (io) throw new AsmError(line, "LDS # non ha variante io");
    return withAddr([0xaa], operand.slice(1));
  }

  // LD rH/rL,#imm and CPA rH/rL,#imm
  m = operand.match(/^([XYU])([HL])\s*,\s*#(.+)$/i);
  if ((mn === "LD" || mn === "CPA") && m) {
    if (io) throw new AsmError(line, `${mn} ${m[1]}${m[2]},# non ha variante io`);
    const base = 0x40 + REGS.indexOf(m[1].toUpperCase()) * 0x10;
    const low = mn === "LD"
      ? (m[2].toUpperCase() === "H" ? 0x8 : 0xa)
      : (m[2].toUpperCase() === "H" ? 0xc : 0xe);
    return withImm8([base + low], m[3]);
  }

  // ANM/ORM/BIT/ADM (r),#imm [io]  and  ANM/ORM/BIT/ADM addr,#imm [io]
  if (MEMIMM[mn] !== undefined) {
    m = operand.match(/^\(([XYU])\)\s*,\s*#(.+)$/i);
    if (m) {
      const opcode = 0x40 + REGS.indexOf(m[1].toUpperCase()) * 0x10 +
        MEMIMM[mn];
      return withImm8(io ? [0xfd, opcode] : [opcode], m[2]);
    }
    m = operand.match(/^(.+?)\s*,\s*#(.+)$/);
    if (m && mn !== "BIT" || m && !/^\(/.test(operand)) {
      const opcode = 0xe0 + MEMIMM[mn];
      return {
        size: io ? 5 : 4,
        encode: (sym, pass) => {
          const v = word(evalExpr(m![1], sym, addr, line, pass), line);
          const imm = byte(
            evalExpr(m![2], sym, addr, line, pass),
            line,
            "immediato",
          );
          return io
            ? [0xfd, opcode, v >> 8, v & 0xff, imm]
            : [opcode, v >> 8, v & 0xff, imm];
        },
      };
    }
  }

  // INC/DEC rL, INC/DEC r, STA/LDA (r)+/(r)-
  m = opNorm.match(/^([XYU])(L)?$/);
  if ((mn === "INC" || mn === "DEC") && m) {
    if (io) throw new AsmError(line, `${mn} non ha variante io`);
    const base = 0x40 + REGS.indexOf(m[1]) * 0x10;
    const low = m[2]
      ? (mn === "INC" ? 0x0 : 0x2)
      : (mn === "INC" ? 0x4 : 0x6);
    return fixed([base + low]);
  }
  m = opNorm.match(/^\(([XYU])\)([+-])$/);
  if ((mn === "STA" || mn === "LDA") && m) {
    if (io) throw new AsmError(line, `${mn} (${m[1]})${m[2]} non ha variante io`);
    const base = 0x40 + REGS.indexOf(m[1]) * 0x10;
    const low = mn === "STA" ? (m[2] === "+" ? 0x1 : 0x3)
      : (m[2] === "+" ? 0x5 : 0x7);
    return fixed([base + low]);
  }

  // LDX r / POP r (FD group forms)
  m = opNorm.match(/^([XYU])$/);
  if ((mn === "LDX" || mn === "POP") && m) {
    if (io) throw new AsmError(line, `${mn} ${m[1]} è già la forma io`);
    const base = REGS.indexOf(m[1]) * 0x10;
    return fixed([0xfd, base + (mn === "LDX" ? 0x8 : 0xa)]);
  }

  // Accumulator group: SBC/ADC/LDA/CPA/AND/ORA/DCS/EOR/BIT/STA
  if (GROUP[mn] !== undefined || mn === "STA") {
    // #imm form
    if (operand.startsWith("#")) {
      if (io) throw new AsmError(line, `${mn} # non ha variante io`);
      if (IMM8[mn] === undefined) {
        throw new AsmError(line, `${mn} non ha forma immediata`);
      }
      return withImm8([IMM8[mn]], operand.slice(1));
    }
    // rH / rL form
    m = opNorm.match(/^([XYU])([HL])$/);
    if (m) {
      if (io) throw new AsmError(line, `${mn} ${m[1]}${m[2]} non ha variante io`);
      const idx = REGS.indexOf(m[1]);
      if (mn === "STA") {
        return fixed([idx * 0x10 + (m[2] === "H" ? 0x8 : 0xa)]);
      }
      if (m[2] === "L") {
        if (!["SBC", "ADC", "LDA", "CPA"].includes(mn)) {
          throw new AsmError(line, `${mn} ${m[1]}L non esiste`);
        }
        return fixed([idx * 0x10 + GROUP[mn] - 1]);
      }
      // rH: SBC/ADC/LDA/CPA live at 80/90/A0 groups.
      if (!["SBC", "ADC", "LDA", "CPA"].includes(mn)) {
        throw new AsmError(line, `${mn} ${m[1]}H non esiste`);
      }
      const base = [0x80, 0x90, 0xa0][idx];
      return fixed([base + GROUP[mn] - 1]);
    }
    // (r) form
    m = opNorm.match(/^\(([XYU])\)$/);
    if (m) {
      const idx = REGS.indexOf(m[1]);
      const low = mn === "STA" ? 0xe : GROUP[mn];
      return fixed(io ? [0xfd, idx * 0x10 + low] : [idx * 0x10 + low]);
    }
    // absolute address form
    if (ABS16[mn] !== undefined) {
      return withAddr(io ? [0xfd, ABS16[mn]] : [ABS16[mn]], operand);
    }
    throw new AsmError(line, `operando non valido per ${mn}: "${rawOperand}"`);
  }

  throw new AsmError(line, `mnemonico sconosciuto: ${mn}`);
}

// --- directives ------------------------------------------------------

function splitList(operand: string, line: number): string[] {
  const parts: string[] = [];
  let cur = "";
  let inString = false;
  for (const ch of operand) {
    if (ch === '"') inString = !inString;
    if (ch === "," && !inString) {
      parts.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (inString) throw new AsmError(line, "stringa non chiusa");
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function encodeDirective(stmt: Stmt): Encoded | null {
  const { line, addr, mnemonic: mn, operand } = stmt;
  switch (mn) {
    case "DB": {
      const items = splitList(operand, line);
      if (!items.length) throw new AsmError(line, "DB senza valori");
      const size = items.reduce(
        (n, it) =>
          n + (it.startsWith('"')
            ? it.length - 2
            : /^FD\s+[0-9a-fA-F]{2}$/i.test(it)
            ? 2
            : 1),
        0,
      );
      return {
        size,
        encode: (sym, pass) => {
          const out: number[] = [];
          for (const it of items) {
            const fd = it.match(/^FD\s+([0-9a-fA-F]{2})$/i);
            if (fd) {
              out.push(0xfd, parseInt(fd[1], 16));
            } else if (it.startsWith('"') && it.endsWith('"') && it.length >= 2) {
              for (const ch of it.slice(1, -1)) {
                out.push(byte(ch.charCodeAt(0), line, "carattere"));
              }
            } else {
              out.push(byte(evalExpr(it, sym, addr, line, pass), line));
            }
          }
          return out;
        },
      };
    }
    case "DW": {
      const items = splitList(operand, line);
      if (!items.length) throw new AsmError(line, "DW senza valori");
      return {
        size: items.length * 2,
        encode: (sym, pass) =>
          items.flatMap((it) => {
            const v = word(evalExpr(it, sym, addr, line, pass), line, "word");
            return [v >> 8, v & 0xff];
          }),
      };
    }
    case "DS": {
      const items = splitList(operand, line);
      if (!items.length || items.length > 2) {
        throw new AsmError(line, "DS vuole conteggio[, riempimento]");
      }
      return {
        size: -1, // resolved by caller, needs the count in pass 1
        encode: () => [],
      };
    }
    default:
      return null;
  }
}

// --- main entry ------------------------------------------------------

function stripComment(line: string): string {
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inString = !inString;
    if (!inString && ch === ";") return line.slice(0, i);
    if (!inString && ch === "/" && line[i + 1] === "/") {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Assemble LH5801 source. `origin` is the default address before any
 * ORG directive. Throws AsmError with the source line on any error.
 */
let allowFarBranches = false;

export function assemble(
  source: string,
  origin = 0x4100,
  options?: { allowFarBranches?: boolean },
): AsmResult {
  allowFarBranches = options?.allowFarBranches ?? false;
  try {
    return assembleInner(source, origin);
  } finally {
    allowFarBranches = false;
  }
}

function assembleInner(source: string, origin: number): AsmResult {
  const symbols = new Map<string, number>();
  const stmts: Stmt[] = [];
  let pc = origin & 0xffff;
  let firstAddr: number | null = null;

  const define = (name: string, value: number, line: number) => {
    if (symbols.has(name)) {
      throw new AsmError(line, `etichetta duplicata: ${name}`);
    }
    symbols.set(name, value & 0xffff);
  };

  // Pass 1: parse, define labels/constants, size every statement.
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const text = lines[i].trim();
    let rest = stripComment(lines[i]).trim();
    if (!rest) continue;

    // label:  (possibly followed by a statement on the same line)
    let label: string | undefined;
    const labelMatch = rest.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
    if (labelMatch) {
      label = labelMatch[1];
      define(label, pc, lineNo);
      rest = labelMatch[2].trim();
      if (!rest) {
        stmts.push({
          line: lineNo, addr: pc, size: 0, label, mnemonic: "",
          operand: "", text,
        });
        continue;
      }
    }

    // NAME EQU expr  /  NAME = expr
    const equMatch = rest.match(
      /^([A-Za-z_][A-Za-z0-9_]*)\s+(?:EQU|=)\s*(.+)$/i,
    ) ?? rest.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
    if (
      equMatch && !label &&
      !["PV", "PU", "DP", "BF"].includes(equMatch[1].toUpperCase())
    ) {
      const value = evalExpr(equMatch[2], symbols, pc, lineNo, 2);
      define(equMatch[1], value, lineNo);
      stmts.push({
        line: lineNo, addr: pc, size: 0, mnemonic: "EQU",
        operand: equMatch[2], text,
      });
      continue;
    }

    const parts = rest.match(/^(\S+)\s*(.*)$/)!;
    const mnemonic = parts[1].toUpperCase();
    const operand = parts[2].trim();

    if (mnemonic === "END") break;
    if (mnemonic === "ORG") {
      pc = word(evalExpr(operand, symbols, pc, lineNo, 2), lineNo, "ORG");
      stmts.push({
        line: lineNo, addr: pc, size: 0, label, mnemonic, operand, text,
      });
      continue;
    }

    const stmt: Stmt = {
      line: lineNo, addr: pc, size: 0, label, mnemonic, operand, text,
    };
    if (mnemonic === "DS") {
      const items = splitList(operand, lineNo);
      if (!items.length || items.length > 2) {
        throw new AsmError(lineNo, "DS vuole conteggio[, riempimento]");
      }
      const count = evalExpr(items[0], symbols, pc, lineNo, 2);
      range(count, 0, 0x10000, lineNo, "conteggio DS");
      stmt.size = count;
    } else {
      const enc = encodeDirective(stmt) ?? encodeInstruction(stmt);
      stmt.size = enc.size;
    }
    if (stmt.size > 0 && firstAddr === null) firstAddr = pc;
    stmts.push(stmt);
    pc = (pc + stmt.size) & 0xffff;
    if (pc < stmt.addr && stmt.size > 0) {
      // Wrapped past FFFF: allowed only if it lands exactly at 0.
      if (pc !== 0) {
        throw new AsmError(lineNo, "il codice supera $FFFF");
      }
    }
  }

  // Pass 2: encode, collect bytes and listing.
  const emitted = new Map<number, number>();
  const listing: AsmListingLine[] = [];
  let lastAddr = firstAddr ?? origin;
  for (const stmt of stmts) {
    if (stmt.size === 0) {
      listing.push({ line: stmt.line, addr: stmt.addr, bytes: [], text: stmt.text });
      continue;
    }
    let bytes: number[];
    if (stmt.mnemonic === "DS") {
      const items = splitList(stmt.operand, stmt.line);
      const fill = items.length > 1
        ? byte(evalExpr(items[1], symbols, stmt.addr, stmt.line, 2), stmt.line)
        : 0;
      bytes = new Array(stmt.size).fill(fill);
    } else {
      const enc = encodeDirective(stmt) ?? encodeInstruction(stmt);
      bytes = enc.encode(symbols, 2);
      if (bytes.length !== stmt.size) {
        throw new AsmError(
          stmt.line,
          `errore interno: dimensione ${bytes.length} != ${stmt.size}`,
        );
      }
    }
    bytes.forEach((b, k) => emitted.set((stmt.addr + k) & 0xffff, b));
    lastAddr = Math.max(lastAddr, stmt.addr + bytes.length);
    listing.push({
      line: stmt.line, addr: stmt.addr, bytes, text: stmt.text,
    });
  }

  const start = firstAddr ?? origin;
  const flat = new Uint8Array(Math.max(0, lastAddr - start));
  for (const [addr, b] of emitted) {
    if (addr >= start && addr < lastAddr) flat[addr - start] = b;
  }
  return { origin: start, bytes: flat, listing, symbols };
}

/** Human-readable listing: address, bytes, source line. */
export function formatListing(result: AsmResult): string {
  return result.listing
    .map((l) => {
      const bs = l.bytes.map(hex2).join(" ").padEnd(17);
      return `${hex4(l.addr)}  ${bs} ${l.text}`;
    })
    .join("\n");
}
