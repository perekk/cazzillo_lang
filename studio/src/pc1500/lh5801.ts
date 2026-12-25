// Sharp LH5801 CPU core, written for private use from public technical
// documentation (PC-1500 Technical Reference Manual descriptions and the
// publicly documented opcode semantics). No ROM or firmware is included.
//
// Registers: P (PC), S (stack), U/X/Y (16-bit pointer pairs, also usable
// as UH/UL etc.), A (accumulator), T (status: H V Z IE C in bits 4..0),
// TM (9-bit timer latch), and the PU/PV/DP/BF flip-flops.
// Two address spaces: ME0 "program" and ME1 "io" (FD-prefixed opcodes).
// Interrupt vectors: MI FFF8, timer FFFA, NMI FFFC, reset FFFE
// (big-endian words).

export interface Bus {
  read(addr: number): number;
  write(addr: number, value: number): void;
  ioRead(addr: number): number;
  ioWrite(addr: number, value: number): void;
  inPort(): number;
}

export const FLAG_C = 0x01;
export const FLAG_IE = 0x02;
export const FLAG_Z = 0x04;
export const FLAG_V = 0x08;
export const FLAG_H = 0x10;

type RegName = "x" | "y" | "u";

export class Lh5801 {
  p = 0;
  s = 0;
  u = 0;
  x = 0;
  y = 0;
  a = 0;
  t = 0;
  tm = 0;
  bf = 0;
  dp = 0;
  pu = 0;
  pv = 0;
  halted = false;
  cycles = 0;
  illegalOpcode: string | null = null;

  private irqMi = false;
  private irqTimer = false;
  private irqNmi = false;

  constructor(private bus: Bus) {}

  reset(): void {
    this.p = (this.bus.read(0xfffe) << 8) | this.bus.read(0xffff);
    this.halted = false;
    this.irqMi = this.irqTimer = this.irqNmi = false;
    this.illegalOpcode = null;
  }

  raiseMi(): void { this.irqMi = true; this.halted = false; }
  raiseTimer(): void { this.irqTimer = true; this.halted = false; }
  raiseNmi(): void { this.irqNmi = true; this.halted = false; }

  private reg(name: RegName): number { return this[name]; }
  private setReg(name: RegName, v: number): void { this[name] = v & 0xffff; }
  private regL(name: RegName): number { return this[name] & 0xff; }
  private regH(name: RegName): number { return (this[name] >> 8) & 0xff; }
  private setRegL(name: RegName, v: number): void {
    this[name] = (this[name] & 0xff00) | (v & 0xff);
  }
  private setRegH(name: RegName, v: number): void {
    this[name] = (this[name] & 0x00ff) | ((v & 0xff) << 8);
  }

  private fetch(): number {
    const v = this.bus.read(this.p);
    this.p = (this.p + 1) & 0xffff;
    return v;
  }
  private fetchWord(): number {
    const hi = this.fetch();
    return (hi << 8) | this.fetch();
  }

  private addGeneric(left: number, right: number, carry: number): number {
    const res = left + right + carry;
    const c = res & 0x100;
    const v = ((left & 0x7f) + (right & 0x7f) + carry) & 0x80;
    this.t &= ~(FLAG_H | FLAG_V | FLAG_Z | FLAG_C);
    if (!(res & 0xff)) this.t |= FLAG_Z;
    if (c) this.t |= FLAG_C;
    if (((left & 0xf) + (right & 0xf) + carry) & 0x10) this.t |= FLAG_H;
    if ((c && !v) || (!c && v)) this.t |= FLAG_V;
    return res & 0xff;
  }
  private adc(data: number): void {
    this.a = this.addGeneric(this.a, data, this.t & FLAG_C);
  }
  private sbc(data: number): void {
    this.a = this.addGeneric(this.a, data ^ 0xff, this.t & FLAG_C);
  }
  private cpa(a: number, b: number): void {
    this.addGeneric(a, b ^ 0xff, 1);
  }
  private decimalAdd(left: number, right: number, carry: number): number {
    const res = this.addGeneric(left, right, carry);
    let da: number;
    if (!(this.t & FLAG_C) && !(this.t & FLAG_H)) da = 0x9a;
    else if (!(this.t & FLAG_C) && (this.t & FLAG_H)) da = 0xa0;
    else if ((this.t & FLAG_C) && !(this.t & FLAG_H)) da = 0xfa;
    else da = 0x00;
    return (res + da) & 0xff;
  }
  private dca(data: number): void {
    this.a = (this.a + 0x66) & 0xff;
    this.a = this.decimalAdd(this.a, data, this.t & FLAG_C);
  }
  private dcs(data: number): void {
    this.a = this.decimalAdd(this.a, data ^ 0xff, this.t & FLAG_C);
  }
  private setZ(v: number): void {
    this.t &= ~FLAG_Z;
    if (!v) this.t |= FLAG_Z;
  }
  private lda(data: number): void { this.a = data & 0xff; this.setZ(this.a); }
  private andA(data: number): void { this.a &= data; this.setZ(this.a); }
  private ora(data: number): void { this.a |= data; this.setZ(this.a); }
  private eor(data: number): void { this.a ^= data; this.setZ(this.a); }
  private bit(a: number, b: number): void { this.setZ(a & b); }

  private push(data: number): void {
    this.bus.write(this.s, data & 0xff);
    this.s = (this.s - 1) & 0xffff;
  }
  private pushWord(data: number): void {
    this.push(data & 0xff);
    this.push(data >> 8);
  }
  private popA(): void {
    this.s = (this.s + 1) & 0xffff;
    this.lda(this.bus.read(this.s));
  }
  private popWord(name: RegName): void {
    const v = (this.bus.read((this.s + 1) & 0xffff) << 8) |
      this.bus.read((this.s + 2) & 0xffff);
    this.s = (this.s + 2) & 0xffff;
    this.setReg(name, v);
  }
  private rtn(): void {
    this.p = (this.bus.read((this.s + 1) & 0xffff) << 8) |
      this.bus.read((this.s + 2) & 0xffff);
    this.s = (this.s + 2) & 0xffff;
  }
  private rti(): void {
    this.p = (this.bus.read((this.s + 1) & 0xffff) << 8) |
      this.bus.read((this.s + 2) & 0xffff);
    this.t = this.bus.read((this.s + 3) & 0xffff);
    this.s = (this.s + 3) & 0xffff;
  }

  private branch(taken: boolean, plus: boolean): number {
    const off = this.fetch();
    if (taken) {
      this.p = (this.p + (plus ? off : -off)) & 0xffff;
      return 3;
    }
    return 0;
  }
  private vector(taken: boolean, nr: number): number {
    let extra = 0;
    if (taken) {
      this.pushWord(this.p);
      this.p = (this.bus.read(0xff00 + nr) << 8) |
        this.bus.read(0xff00 + nr + 1);
      extra = 13;
    }
    this.t &= ~FLAG_Z;
    return extra;
  }
  private adr(name: RegName): void {
    const lo = this.addGeneric(this.regL(name), this.a, 0);
    this.setRegL(name, lo);
    if (this.t & FLAG_C) this.setRegH(name, this.regH(name) + 1);
  }
  private rol(): void {
    const n = this.a;
    this.a = ((n << 1) | (this.t & FLAG_C)) & 0xff;
    this.shiftFlags(n, this.a, 0x80, 0x10,
      ((n >> 6) & 1) !== ((n >> 7) & 1));
  }
  private shl(): void {
    const n = this.a;
    this.a = (n << 1) & 0xff;
    this.shiftFlags(n, this.a, 0x80, 0x10,
      ((n >> 6) & 1) !== ((n >> 7) & 1));
  }
  private ror(): void {
    const n = this.a;
    this.a = ((n | ((this.t & FLAG_C) << 8)) >> 1) & 0xff;
    this.shiftFlags(n, this.a, 0x01, 0x08,
      ((n & 1) && ((this.a >> 1) & 1)) !== 0 ||
      ((this.a & 1) && ((n >> 1) & 1)) !== 0);
  }
  private shr(): void {
    const n = this.a;
    this.a = (n >> 1) & 0xff;
    this.shiftFlags(n, this.a, 0x01, 0x08,
      ((n & 1) && ((this.a >> 1) & 1)) !== 0 ||
      ((this.a & 1) && ((n >> 1) & 1)) !== 0);
  }
  private shiftFlags(n: number, result: number, carryBit: number,
    halfBit: number, overflow: boolean): void {
    this.t &= ~(FLAG_H | FLAG_V | FLAG_Z | FLAG_C);
    if (n & carryBit) this.t |= FLAG_C;
    if (!result) this.t |= FLAG_Z;
    if (result & halfBit) this.t |= FLAG_H;
    if (overflow) this.t |= FLAG_V;
  }
  private drl(read: (a: number) => number, write: (a: number, v: number) => void,
    addr: number): void {
    const t = this.a | (read(addr) << 8);
    this.a = (t >> 8) & 0xff;
    write(addr, (t >> 4) & 0xff);
  }
  private drr(read: (a: number) => number, write: (a: number, v: number) => void,
    addr: number): void {
    const t = read(addr) | (this.a << 8);
    this.a = t & 0xff;
    write(addr, (t >> 4) & 0xff);
  }

  private checkIrq(): void {
    const take = (vectorAddr: number) => {
      this.push(this.t);
      this.t &= ~FLAG_IE;
      this.pushWord(this.p);
      this.p = (this.bus.read(vectorAddr) << 8) |
        this.bus.read(vectorAddr + 1);
      this.halted = false;
    };
    if (this.irqNmi) { this.irqNmi = false; take(0xfffc); }
    else if (this.irqTimer && (this.t & FLAG_IE)) {
      this.irqTimer = false; take(0xfffa);
    } else if (this.irqMi && (this.t & FLAG_IE)) {
      this.irqMi = false; take(0xfff8);
    }
  }

  /** Execute one instruction; returns cycles consumed. */
  step(): number {
    this.checkIrq();
    if (this.halted) { this.cycles += 4; return 4; }
    const startP = this.p;
    const op = this.fetch();
    let cyc = this.execute(op, false);
    if (cyc < 0) {
      this.illegalOpcode =
        `illegal opcode ${op.toString(16).padStart(2, "0")} at ${
          startP.toString(16).padStart(4, "0")}`;
      this.halted = true;
      cyc = 4;
    }
    this.cycles += cyc;
    return cyc;
  }

  run(maxCycles: number): number {
    let done = 0;
    while (done < maxCycles && !this.illegalOpcode) done += this.step();
    return done;
  }

  private execute(op: number, io: boolean): number {
    const read = io
      ? (a: number) => this.bus.ioRead(a)
      : (a: number) => this.bus.read(a);
    const write = io
      ? (a: number, v: number) => this.bus.ioWrite(a, v)
      : (a: number, v: number) => this.bus.write(a, v);
    const regs: RegName[] = ["x", "y", "u"];

    if (io) return this.executeFd(op, read, write);

    // 0x00-0x2F: register groups X/Y/U, accumulator operations
    if (op < 0x30) {
      const r = regs[op >> 4];
      const addr = this.reg(r);
      switch (op & 0x0f) {
        case 0x0: this.sbc(this.regL(r)); return 6;
        case 0x1: this.sbc(read(addr)); return 7;
        case 0x2: this.adc(this.regL(r)); return 6;
        case 0x3: this.adc(read(addr)); return 7;
        case 0x4: this.lda(this.regL(r)); return 5;
        case 0x5: this.lda(read(addr)); return 6;
        case 0x6: this.cpa(this.a, this.regL(r)); return 6;
        case 0x7: this.cpa(this.a, read(addr)); return 7;
        case 0x8: this.setRegH(r, this.a); return 5;
        case 0x9: this.andA(read(addr)); return 7;
        case 0xa: this.setRegL(r, this.a); return 5;
        case 0xb: this.ora(read(addr)); return 7;
        case 0xc: this.dcs(read(addr)); return 13;
        case 0xd: this.eor(read(addr)); return 7;
        case 0xe: write(addr, this.a); return 6;
        case 0xf: this.bit(read(addr), this.a); return 7;
      }
    }
    if (op === 0x38) return 5; // NOP

    // 0x40-0x6F: register groups, increment/load/store/immediate
    if (op >= 0x40 && op < 0x70) {
      const r = regs[(op >> 4) - 4];
      const addr = this.reg(r);
      switch (op & 0x0f) {
        case 0x0: this.setRegL(r, this.addGeneric(this.regL(r), 1, 0)); return 5;
        case 0x1: write(addr, this.a); this.setReg(r, addr + 1); return 6;
        case 0x2: this.setRegL(r, this.addGeneric(this.regL(r), 0xff, 0)); return 5;
        case 0x3: write(addr, this.a); this.setReg(r, addr - 1); return 6;
        case 0x4: this.setReg(r, addr + 1); return 5;
        case 0x5: this.lda(read(addr)); this.setReg(r, addr + 1); return 6;
        case 0x6: this.setReg(r, addr - 1); return 5;
        case 0x7: this.lda(read(addr)); this.setReg(r, addr - 1); return 6;
        case 0x8: this.setRegH(r, this.fetch()); return 6;
        case 0x9: {
          const v = read(addr) & this.fetch();
          this.setZ(v); write(addr, v); return 13;
        }
        case 0xa: this.setRegL(r, this.fetch()); return 6;
        case 0xb: {
          const v = read(addr) | this.fetch();
          this.setZ(v); write(addr, v); return 13;
        }
        case 0xc: this.cpa(this.regH(r), this.fetch()); return 7;
        case 0xd: this.bit(read(addr), this.fetch()); return 10;
        case 0xe: this.cpa(this.regL(r), this.fetch()); return 7;
        case 0xf: {
          const v = this.addGeneric(read(addr), this.fetch(), 0);
          write(addr, v); return 13;
        }
      }
    }

    // Short vector calls: even opcodes C0-FE
    if (op >= 0xc0 && (op & 1) === 0) return 4 + this.vector(true, op);

    switch (op) {
      case 0x80: this.sbc(this.regH("x")); return 6;
      case 0x81: return 8 + this.branch(!(this.t & FLAG_C), true);
      case 0x82: this.adc(this.regH("x")); return 6;
      case 0x83: return 8 + this.branch(!!(this.t & FLAG_C), true);
      case 0x84: this.lda(this.regH("x")); return 5;
      case 0x85: return 8 + this.branch(!(this.t & FLAG_H), true);
      case 0x86: this.cpa(this.a, this.regH("x")); return 6;
      case 0x87: return 8 + this.branch(!!(this.t & FLAG_H), true);
      case 0x88: { // LOP: decrement UL, branch back while nonzero
        const off = this.fetch();
        const before = this.regL("u");
        this.setRegL("u", before - 1);
        if (before !== 0) {
          this.p = (this.p - off) & 0xffff;
          return 11;
        }
        return 8;
      }
      case 0x89: return 8 + this.branch(!(this.t & FLAG_Z), true);
      case 0x8a: this.rti(); return 14;
      case 0x8b: return 8 + this.branch(!!(this.t & FLAG_Z), true);
      case 0x8c: this.dca(read(this.x)); return 15;
      case 0x8d: return 8 + this.branch(!(this.t & FLAG_V), true);
      case 0x8e: return 5 + this.branch(true, true);
      case 0x8f: return 8 + this.branch(!!(this.t & FLAG_V), true);
      case 0x90: this.sbc(this.regH("y")); return 6;
      case 0x91: return 8 + this.branch(!(this.t & FLAG_C), false);
      case 0x92: this.adc(this.regH("y")); return 6;
      case 0x93: return 8 + this.branch(!!(this.t & FLAG_C), false);
      case 0x94: this.lda(this.regH("y")); return 5;
      case 0x95: return 8 + this.branch(!(this.t & FLAG_H), false);
      case 0x96: this.cpa(this.a, this.regH("y")); return 6;
      case 0x97: return 8 + this.branch(!!(this.t & FLAG_H), false);
      case 0x99: return 8 + this.branch(!(this.t & FLAG_Z), false);
      case 0x9a: this.rtn(); return 11;
      case 0x9b: return 8 + this.branch(!!(this.t & FLAG_Z), false);
      case 0x9c: this.dca(read(this.y)); return 15;
      case 0x9d: return 8 + this.branch(!(this.t & FLAG_V), false);
      case 0x9e: return 6 + this.branch(true, false);
      case 0x9f: return 8 + this.branch(!!(this.t & FLAG_V), false);
      case 0xa0: this.sbc(this.regH("u")); return 6;
      case 0xa1: this.sbc(read(this.fetchWord())); return 13;
      case 0xa2: this.adc(this.regH("u")); return 6;
      case 0xa3: this.adc(read(this.fetchWord())); return 13;
      case 0xa4: this.lda(this.regH("u")); return 5;
      case 0xa5: this.lda(read(this.fetchWord())); return 12;
      case 0xa6: this.cpa(this.a, this.regH("u")); return 6;
      case 0xa7: this.cpa(this.a, read(this.fetchWord())); return 13;
      case 0xa8: this.pv = 1; return 4;
      case 0xa9: this.andA(read(this.fetchWord())); return 13;
      case 0xaa: this.s = this.fetchWord(); return 6;
      case 0xab: this.ora(read(this.fetchWord())); return 13;
      case 0xac: this.dca(read(this.u)); return 15;
      case 0xad: this.eor(read(this.fetchWord())); return 13;
      case 0xae: write(this.fetchWord(), this.a); return 12;
      case 0xaf: this.bit(read(this.fetchWord()), this.a); return 13;
      case 0xb1: this.sbc(this.fetch()); return 7;
      case 0xb3: this.adc(this.fetch()); return 7;
      case 0xb5: this.lda(this.fetch()); return 6;
      case 0xb7: this.cpa(this.a, this.fetch()); return 7;
      case 0xb8: this.pv = 0; return 4;
      case 0xb9: this.andA(this.fetch()); return 7;
      case 0xba: this.p = this.fetchWord(); return 12;
      case 0xbb: this.ora(this.fetch()); return 7;
      case 0xbd: this.eor(this.fetch()); return 7;
      case 0xbe: { const n = this.fetchWord(); this.pushWord(this.p); this.p = n; return 19; }
      case 0xbf: this.bit(this.a, this.fetch()); return 7;
      case 0xc1: return 8 + this.vector(!(this.t & FLAG_C), this.fetch());
      case 0xc3: return 8 + this.vector(!!(this.t & FLAG_C), this.fetch());
      case 0xc5: return 8 + this.vector(!(this.t & FLAG_H), this.fetch());
      case 0xc7: return 8 + this.vector(!!(this.t & FLAG_H), this.fetch());
      case 0xc9: return 8 + this.vector(!(this.t & FLAG_Z), this.fetch());
      case 0xcb: return 8 + this.vector(!!(this.t & FLAG_Z), this.fetch());
      case 0xcd: return 7 + this.vector(true, this.fetch());
      case 0xcf: return 8 + this.vector(!!(this.t & FLAG_V), this.fetch());
      case 0xd1: this.ror(); return 6;
      case 0xd3: this.drr(read, write, this.x); return 12;
      case 0xd5: this.shr(); return 6;
      case 0xd7: this.drl(read, write, this.x); return 12;
      case 0xd9: this.shl(); return 6;
      case 0xdb: this.rol(); return 6;
      case 0xdd: this.a = this.addGeneric(this.a, 1, 0); return 5;
      case 0xdf: this.a = this.addGeneric(this.a, 0xff, 0); return 5;
      case 0xe1: this.pu = 1; return 4;
      case 0xe3: this.pu = 0; return 4;
      case 0xe9: {
        const adr = this.fetchWord();
        const v = read(adr) & this.fetch();
        this.setZ(v); write(adr, v); return 19;
      }
      case 0xeb: {
        const adr = this.fetchWord();
        const v = read(adr) | this.fetch();
        this.setZ(v); write(adr, v); return 19;
      }
      case 0xed: {
        const adr = this.fetchWord();
        this.bit(read(adr), this.fetch()); return 16;
      }
      case 0xef: {
        const adr = this.fetchWord();
        const v = this.addGeneric(read(adr), this.fetch(), 0);
        write(adr, v); return 19;
      }
      case 0xf1: this.a = ((this.a << 4) | (this.a >> 4)) & 0xff; return 6;
      case 0xf5: write(this.y, read(this.x));
        this.y = (this.y + 1) & 0xffff; this.x = (this.x + 1) & 0xffff;
        return 7;
      case 0xf7: this.cpa(this.a, read(this.x));
        this.x = (this.x + 1) & 0xffff; return 7;
      case 0xf9: this.t &= ~FLAG_C; return 4;
      case 0xfb: this.t |= FLAG_C; return 4;
      case 0xfd: return this.execute(this.fetch(), true);
      default: return -1;
    }
  }

  private executeFd(op: number, read: (a: number) => number,
    write: (a: number, v: number) => void): number {
    const regs: RegName[] = ["x", "y", "u"];
    // FD 0x01-0x2F: I/O-space variants of the register groups
    if (op < 0x30) {
      const r = regs[op >> 4];
      const addr = this.reg(r);
      switch (op & 0x0f) {
        case 0x1: this.sbc(read(addr)); return 11;
        case 0x3: this.adc(read(addr)); return 11;
        case 0x5: this.lda(read(addr)); return 10;
        case 0x7: this.cpa(this.a, read(addr)); return 11;
        case 0x8: this.x = this.reg(r); return 11;
        case 0x9: this.andA(read(addr)); return 11;
        case 0xa: this.popWord(r); return 15;
        case 0xb: this.ora(read(addr)); return 11;
        case 0xc: this.dcs(read(addr)); return 17;
        case 0xd: this.eor(read(addr)); return 11;
        case 0xe: write(addr, this.a); return 10;
        case 0xf: this.bit(read(addr), this.a); return 11;
        default: return -1;
      }
    }
    switch (op) {
      case 0x40: this.setRegH("x", this.addGeneric(this.regH("x"), 1, 0)); return 9;
      case 0x42: this.setRegH("x", this.addGeneric(this.regH("x"), 0xff, 0)); return 9;
      case 0x48: this.x = this.s; return 11;
      case 0x49: { const v = read(this.x) & this.fetch(); this.setZ(v); write(this.x, v); return 17; }
      case 0x4a: return 11;
      case 0x4b: { const v = read(this.x) | this.fetch(); this.setZ(v); write(this.x, v); return 17; }
      case 0x4c: this.bf = 0; return 8;
      case 0x4d: this.bit(read(this.x), this.fetch()); return 14;
      case 0x4e: this.s = this.x; return 11;
      case 0x4f: { const v = this.addGeneric(read(this.x), this.fetch(), 0); write(this.x, v); return 17; }
      case 0x50: this.setRegH("y", this.addGeneric(this.regH("y"), 1, 0)); return 9;
      case 0x52: this.setRegH("y", this.addGeneric(this.regH("y"), 0xff, 0)); return 9;
      case 0x58: this.x = this.p; return 11;
      case 0x59: { const v = read(this.y) & this.fetch(); this.setZ(v); write(this.y, v); return 17; }
      case 0x5a: this.y = this.x; return 11;
      case 0x5b: { const v = read(this.y) | this.fetch(); this.setZ(v); write(this.y, v); return 17; }
      case 0x5d: this.bit(read(this.y), this.fetch()); return 14;
      case 0x5e: this.p = this.x; return 11;
      case 0x5f: { const v = this.addGeneric(read(this.y), this.fetch(), 0); write(this.y, v); return 17; }
      case 0x60: this.setRegH("u", this.addGeneric(this.regH("u"), 1, 0)); return 9;
      case 0x62: this.setRegH("u", this.addGeneric(this.regH("u"), 0xff, 0)); return 9;
      case 0x69: { const v = read(this.u) & this.fetch(); this.setZ(v); write(this.u, v); return 17; }
      case 0x6a: this.u = this.x; return 11;
      case 0x6b: { const v = read(this.u) | this.fetch(); this.setZ(v); write(this.u, v); return 17; }
      case 0x6d: this.bit(read(this.x), this.fetch()); return 14;
      case 0x6f: { const v = this.addGeneric(read(this.u), this.fetch(), 0); write(this.u, v); return 17; }
      case 0x81: this.t |= FLAG_IE; return 8;
      case 0x88: this.pushWord(this.x); return 14;
      case 0x8a: this.popA(); return 12;
      case 0x8c: this.dca(read(this.x)); return 19;
      case 0x8e: return 8;
      case 0x98: this.pushWord(this.y); return 14;
      case 0x9c: this.dca(read(this.y)); return 19;
      case 0xa1: this.sbc(read(this.fetchWord())); return 17;
      case 0xa3: this.adc(read(this.fetchWord())); return 17;
      case 0xa5: this.lda(read(this.fetchWord())); return 16;
      case 0xa7: this.cpa(this.a, read(this.fetchWord())); return 17;
      case 0xa8: this.pushWord(this.u); return 14;
      case 0xa9: this.andA(read(this.fetchWord())); return 17;
      case 0xaa: this.lda(this.t); return 9;
      case 0xab: this.ora(read(this.fetchWord())); return 17;
      case 0xac: this.dca(read(this.u)); return 19;
      case 0xad: this.eor(read(this.fetchWord())); return 17;
      case 0xae: write(this.fetchWord(), this.a); return 16;
      case 0xaf: this.bit(read(this.fetchWord()), this.a); return 17;
      case 0xb1: this.halted = true; return 8;
      case 0xba: this.lda(this.bus.inPort()); return 9;
      case 0xbe: this.t &= ~FLAG_IE; return 8;
      case 0xc0: this.dp = 0; return 8;
      case 0xc1: this.dp = 1; return 8;
      case 0xc8: this.push(this.a); return 11;
      case 0xca: this.adr("x"); return 11;
      case 0xcc: return 9;
      case 0xce: this.tm = this.a; return 9;
      case 0xd3: this.drr(read, write, this.x); return 16;
      case 0xd7: this.drl(read, write, this.x); return 16;
      case 0xda: this.adr("y"); return 11;
      case 0xde: this.tm = this.a | 0x100; return 9;
      case 0xea: this.adr("u"); return 11;
      case 0xe9: { const adr = this.fetchWord(); const v = read(adr) & this.fetch(); this.setZ(v); write(adr, v); return 23; }
      case 0xeb: { const adr = this.fetchWord(); const v = read(adr) | this.fetch(); this.setZ(v); write(adr, v); return 23; }
      case 0xec: this.t = this.a; return 9;
      case 0xed: { const adr = this.fetchWord(); this.bit(read(adr), this.fetch()); return 20; }
      case 0xef: { const adr = this.fetchWord(); const v = this.addGeneric(read(adr), this.fetch(), 0); write(adr, v); return 23; }
      default: return -1;
    }
  }
}
