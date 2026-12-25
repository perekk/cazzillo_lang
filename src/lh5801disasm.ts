// LH5801 disassembler, covering the opcodes the CPU core implements.
// Lengths must match the fetch counts in lh5801.ts exactly: the trace
// and the breakpoint logic rely on them. Mnemonics follow the public
// LH5801 documentation where the name is certain; register-group
// operations are spelled out descriptively (e.g. "LDA (X)").

export interface Disasm {
  addr: number;
  bytes: number[];
  text: string;
  length: number;
}

const hex2 = (v: number) => v.toString(16).toUpperCase().padStart(2, "0");
const hex4 = (v: number) => v.toString(16).toUpperCase().padStart(4, "0");

/** Instruction length in bytes for the opcode at `bytes[0]`. */
export function instructionLength(bytes: ArrayLike<number>): number {
  const op = bytes[0];
  if (op === 0xfd) {
    const op2 = bytes[1] ?? 0;
    if (op2 < 0x30) return 2;
    if ([0x49, 0x4b, 0x4d, 0x4f, 0x59, 0x5b, 0x5d, 0x5f, 0x69, 0x6b, 0x6d, 0x6f]
      .includes(op2)) return 3;
    if (op2 >= 0xa1 && op2 <= 0xaf && op2 % 2 === 1 && op2 !== 0xaa) return 4;
    if (op2 === 0xae) return 4;
    if ([0xe9, 0xeb, 0xed, 0xef].includes(op2)) return 5;
    return 2;
  }
  if (op < 0x30 || op === 0x38) return 1;
  if (op >= 0x40 && op < 0x70) return (op & 0x0f) >= 0x8 ? 2 : 1;
  if (op >= 0x80 && op < 0xa0) return op % 2 === 1 || op === 0x88 || op === 0x8e || op === 0x9e ? 2 : 1;
  if (op >= 0xa0 && op < 0xb0) {
    return [0xa1, 0xa3, 0xa5, 0xa7, 0xa9, 0xaa, 0xab, 0xad, 0xae, 0xaf]
      .includes(op) ? 3 : 1;
  }
  if (op >= 0xb0 && op < 0xc0) {
    if (op === 0xba || op === 0xbe) return 3;
    return [0xb1, 0xb3, 0xb5, 0xb7, 0xb9, 0xbb, 0xbd, 0xbf].includes(op)
      ? 2
      : 1;
  }
  if (op >= 0xc0 && op < 0xd0) return op % 2 === 0 ? 1 : 2;
  if ([0xe9, 0xeb, 0xed, 0xef].includes(op)) return 4;
  return 1;
}

const REGS = ["X", "Y", "U"];
const GROUP_OPS = [
  "SBC", "SBC", "ADC", "ADC", "LDA", "LDA", "CPA", "CPA",
  "STA", "AND", "STA", "ORA", "DCS", "EOR", "STA", "BIT",
];

function groupOperand(op: number): string {
  const r = REGS[op >> 4];
  switch (op & 0x0f) {
    case 0x0: case 0x2: case 0x4: case 0x6: return `${r}L`;
    case 0x8: return `${r}H`;
    case 0xa: return `${r}L`;
    default: return `(${r})`;
  }
}

const SIMPLE: Record<number, string> = {
  0x38: "NOP",
  0x80: "SBC XH", 0x82: "ADC XH", 0x84: "LDA XH", 0x86: "CPA XH",
  0x8a: "RTI", 0x8c: "DCA (X)",
  0x90: "SBC YH", 0x92: "ADC YH", 0x94: "LDA YH", 0x96: "CPA YH",
  0x9a: "RTN", 0x9c: "DCA (Y)",
  0xa0: "SBC UH", 0xa2: "ADC UH", 0xa4: "LDA UH", 0xa6: "CPA UH",
  0xa8: "PV=1", 0xac: "DCA (U)",
  0xb8: "PV=0",
  0xd1: "ROR", 0xd3: "DRR (X)", 0xd5: "SHR", 0xd7: "DRL (X)",
  0xd9: "SHL", 0xdb: "ROL", 0xdd: "INA", 0xdf: "DEA",
  0xe1: "PU=1", 0xe3: "PU=0",
  0xf1: "AEX", 0xf5: "LDI (Y)<-(X)+", 0xf7: "CPI (X)+",
  0xf9: "REC", 0xfb: "SEC",
};

const BRANCHES: Record<number, string> = {
  0x81: "BNC", 0x83: "BC", 0x85: "BNH", 0x87: "BH",
  0x89: "BNZ", 0x8b: "BZ", 0x8d: "BNV", 0x8e: "BRA", 0x8f: "BV",
  0x91: "BNC", 0x93: "BC", 0x95: "BNH", 0x97: "BH",
  0x99: "BNZ", 0x9b: "BZ", 0x9d: "BNV", 0x9e: "BRA", 0x9f: "BV",
};

const IMM8: Record<number, string> = {
  0xb1: "SBC", 0xb3: "ADC", 0xb5: "LDA", 0xb7: "CPA",
  0xb9: "AND", 0xbb: "ORA", 0xbd: "EOR", 0xbf: "BIT",
};

const ABS16: Record<number, string> = {
  0xa1: "SBC", 0xa3: "ADC", 0xa5: "LDA", 0xa7: "CPA",
  0xa9: "AND", 0xab: "ORA", 0xad: "EOR", 0xae: "STA", 0xaf: "BIT",
};

const FD_SIMPLE: Record<number, string> = {
  0x40: "INC XH", 0x42: "DEC XH", 0x48: "LDX S",
  0x4c: "BF=0", 0x4e: "LDS X",
  0x50: "INC YH", 0x52: "DEC YH", 0x58: "LDX P", 0x5a: "LDY X",
  0x5e: "LDP X",
  0x60: "INC UH", 0x62: "DEC UH", 0x6a: "LDU X",
  0x81: "SIE", 0x88: "PSH X", 0x8a: "POP A", 0x8c: "DCA (X) io", 0x98: "PSH Y", 0x9c: "DCA (Y) io",
  0xa8: "PSH U", 0xaa: "LDA T", 0xac: "DCA (U) io",
  0xb1: "HLT", 0xba: "ITA", 0xbe: "RIE",
  0xc0: "DP=0", 0xc1: "DP=1", 0xc8: "PSH A",
  0xca: "ADR X", 0xce: "LDTM A",
  0xd3: "DRR (X) io", 0xd7: "DRL (X) io", 0xda: "ADR Y",
  0xde: "LDTM A+100", 0xea: "ADR U", 0xec: "LDT A",
};

/** Disassemble the instruction at `addr`, reading via `read`. */
export function disassemble(
  addr: number,
  read: (a: number) => number,
): Disasm {
  const head = [read(addr), read(addr + 1), read(addr + 2), read(addr + 3),
    read(addr + 4)];
  const length = instructionLength(head);
  const bytes = head.slice(0, length);
  const op = bytes[0];
  const imm8 = bytes[1] ?? 0;
  const imm16 = ((bytes[1] ?? 0) << 8) | (bytes[2] ?? 0);
  let text: string;

  if (op === 0xfd) {
    const op2 = bytes[1] ?? 0;
    if (op2 < 0x30) {
      const r = REGS[op2 >> 4];
      const names: Record<number, string> = {
        0x1: `SBC (${r}) io`, 0x3: `ADC (${r}) io`, 0x5: `LDA (${r}) io`,
        0x7: `CPA (${r}) io`, 0x8: `LDX ${r}`, 0x9: `AND (${r}) io`,
        0xa: `POP ${r}`, 0xb: `ORA (${r}) io`, 0xc: `DCS (${r}) io`,
        0xd: `EOR (${r}) io`, 0xe: `STA (${r}) io`, 0xf: `BIT (${r}) io`,
      };
      text = names[op2 & 0x0f] ?? `DB FD ${hex2(op2)}`;
    } else if (FD_SIMPLE[op2]) {
      text = FD_SIMPLE[op2];
    } else if (length === 3) {
      const r = REGS[(op2 >> 4) - 4] ?? "X";
      const kind = { 9: "ANM", 0xb: "ORM", 0xd: "BIT", 0xf: "ADM" }[op2 & 0x0f] ??
        "OP";
      text = `${kind} (${r}),#$${hex2(bytes[2])} io`;
    } else if (length === 4) {
      const name = ABS16[op2] ?? "OP";
      text = `${name} $${hex4(((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0))} io`;
    } else if (length === 5) {
      const kind = { 9: "ANM", 0xb: "ORM", 0xd: "BIT", 0xf: "ADM" }[op2 & 0x0f] ??
        "OP";
      text = `${kind} $${hex4(((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0))},#$${
        hex2(bytes[4])
      } io`;
    } else {
      text = `DB FD ${hex2(op2)}`;
    }
  } else if (op < 0x30) {
    text = `${GROUP_OPS[op & 0x0f]} ${groupOperand(op)}`;
  } else if (op >= 0x40 && op < 0x70) {
    const r = REGS[(op >> 4) - 4];
    const low = op & 0x0f;
    if (low === 0x8) text = `LD ${r}H,#$${hex2(imm8)}`;
    else if (low === 0xa) text = `LD ${r}L,#$${hex2(imm8)}`;
    else if (low === 0xc) text = `CPA ${r}H,#$${hex2(imm8)}`;
    else if (low === 0xe) text = `CPA ${r}L,#$${hex2(imm8)}`;
    else if (low === 0x9) text = `ANM (${r}),#$${hex2(imm8)}`;
    else if (low === 0xb) text = `ORM (${r}),#$${hex2(imm8)}`;
    else if (low === 0xd) text = `BIT (${r}),#$${hex2(imm8)}`;
    else if (low === 0xf) text = `ADM (${r}),#$${hex2(imm8)}`;
    else {
      text = [
        `INC ${r}L`, `STA (${r})+`, `DEC ${r}L`, `STA (${r})-`,
        `INC ${r}`, `LDA (${r})+`, `DEC ${r}`, `LDA (${r})-`,
      ][low];
    }
  } else if (BRANCHES[op]) {
    const forward = op < 0x90;
    const target = (addr + 2 + (forward ? imm8 : -imm8)) & 0xffff;
    text = `${BRANCHES[op]} $${hex4(target)}`;
  } else if (op === 0x88) {
    text = `LOP $${hex4((addr + 2 - imm8) & 0xffff)}`;
  } else if (SIMPLE[op]) {
    text = SIMPLE[op];
  } else if (IMM8[op]) {
    text = `${IMM8[op]} #$${hex2(imm8)}`;
  } else if (ABS16[op]) {
    text = `${ABS16[op]} $${hex4(imm16)}`;
  } else if (op === 0xaa) {
    text = `LDS #$${hex4(imm16)}`;
  } else if (op === 0xba) {
    text = `JMP $${hex4(imm16)}`;
  } else if (op === 0xbe) {
    text = `SJP $${hex4(imm16)}`;
  } else if (op >= 0xc0 && op < 0xd0 && op % 2 === 0) {
    text = `VEJ $${hex4(0xff00 + op)}`;
  } else if (op >= 0xc0 && op < 0xd0) {
    const cond = {
      0xc1: "VNC", 0xc3: "VC", 0xc5: "VNH", 0xc7: "VH",
      0xc9: "VNZ", 0xcb: "VZ", 0xcd: "VEJ", 0xcf: "VV",
    }[op] ?? "V?";
    text = `${cond} $${hex4(0xff00 + imm8)}`;
  } else if ([0xe9, 0xeb, 0xed, 0xef].includes(op)) {
    const kind = { 9: "ANM", 0xb: "ORM", 0xd: "BIT", 0xf: "ADM" }[op & 0x0f];
    text = `${kind} $${hex4(imm16)},#$${hex2(bytes[3])}`;
  } else {
    text = `DB $${hex2(op)}`;
  }

  return { addr, bytes, text, length };
}

export function formatDisasm(d: Disasm): string {
  const bs = d.bytes.map(hex2).join(" ").padEnd(14);
  return `${hex4(d.addr)}  ${bs} ${d.text}`;
}
