// Sharp PC-1500 machine: memory map, LCD, keyboard matrix, LH5810 I/O
// port chip and a minimal uPD1990 RTC stub. Private use only; the system
// ROM is supplied by the owner and is never bundled or distributed.
//
// Memory map (ME0):
//   4000-47FF  user RAM (2 KB)
//   4800-6FFF  expansion RAM area (populated here for convenience)
//   7000-77FF  LCD driver RAM (display buffer, mirrored)
//   7800-7FFF  system RAM (1 KB, mirrored)
//   C000-FFFF  system ROM (16 KB)
// I/O space (ME1, FD-prefixed opcodes):
//   F000-F00F  LH5810/LH5811 port controller registers
// Unmapped reads return FF.

import { type Bus, Lh5801 } from "./lh5801.ts";
import { KEY_MATRIX, type KeyDef } from "./keyboard.ts";

export class Pc1500 implements Bus {
  cpu: Lh5801;
  ram = new Uint8Array(0x10000);
  rom: Uint8Array | null = null;
  lcd = new Uint8Array(0x200);
  kbMatrix = 0xff;
  onKey = false;
  pressed = new Set<string>();
  /** VCC present. The BF flip-flop is the power latch: ON/BREAK sets
   *  it through BFI, the OFF instruction (FD 4C) resets it and cuts
   *  VCC. While off, RAM and LCD RAM keep their contents (memory
   *  backup) and the CPU does not execute. */
  powered = true;

  private ioReg = new Uint8Array(0x10);
  private rtcDataOut = 0;
  private rtcTp = 0;
  private rtcClock = 0;

  constructor() {
    this.cpu = new Lh5801(this);
    this.cpu.bf = 1; // VCC on
  }

  loadRom(rom: Uint8Array): void {
    if (rom.length !== 0x4000) {
      throw new Error(`ROM must be 16384 bytes, got ${rom.length}`);
    }
    this.rom = rom.slice();
  }

  reset(clearRam = true): void {
    if (clearRam) {
      this.ram.fill(0);
      this.lcd.fill(0);
    }
    this.kbMatrix = 0xff;
    this.pressed.clear();
    this.onKey = false;
    this.powered = true;
    this.cyclesToTimer = 0;
    this.ioReg.fill(0);
    this.cpu = new Lh5801(this);
    this.cpu.reset();
    this.cpu.bf = 1; // VCC on: BF latch set
  }

  read(addr: number): number {
    addr &= 0xffff;
    if (addr >= 0xc000) return this.rom ? this.rom[addr - 0xc000] : 0xff;
    if (addr >= 0x7000 && addr < 0x7800) return this.lcd[addr & 0x1ff];
    if (addr >= 0x4000 && addr < 0x8000) return this.ram[addr];
    return 0xff;
  }

  write(addr: number, value: number): void {
    addr &= 0xffff;
    value &= 0xff;
    if (addr >= 0xc000) return;
    if (addr >= 0x7000 && addr < 0x7800) {
      this.lcd[addr & 0x1ff] = value;
      // The display RAM is also ordinary storage for BASIC variables.
      this.ram[addr] = value;
      return;
    }
    if (addr >= 0x4000 && addr < 0x8000) this.ram[addr] = value;
  }

  // LH5810 register offsets: RESET=4 U=5 L=6 F=7 OPC=8 G=9 MSK=10 IF=11
  // DDA=12 DDB=13 OPA=14 OPB=15.
  ioRead(addr: number): number {
    addr &= 0xffff;
    if (addr < 0xf000 || addr > 0xf00f) return 0xff;
    const off = addr - 0xf000;
    switch (off) {
      case 11: // IF
        if (this.portB() & ~this.ioReg[13] & 0x80) this.ioReg[off] |= 2;
        else this.ioReg[off] &= 0xfd;
        return this.ioReg[off];
      case 10: // MSK
        return (this.ioReg[off] & 0x0f) |
          ((this.ioReg[15] & 0x80) ? 0x20 : 0);
      case 14: // OPA
        this.ioReg[off] = (this.ioReg[off] & this.ioReg[12]) |
          (0xff & ~this.ioReg[12]);
        return this.ioReg[off];
      case 15: // OPB
        this.ioReg[off] = (this.ioReg[off] & this.ioReg[13]) |
          (this.portB() & ~this.ioReg[13]);
        this.updateIrq();
        return this.ioReg[off];
      default:
        return this.ioReg[off];
    }
  }

  ioWrite(addr: number, value: number): void {
    addr &= 0xffff;
    value &= 0xff;
    if (addr < 0xf000 || addr > 0xf00f) return;
    const off = addr - 0xf000;
    switch (off) {
      case 4: break; // RESET
      case 5: this.ioReg[11] &= 0xfb; this.ioReg[off] = value; break;
      case 6: this.ioReg[11] &= 0xf7; this.ioReg[off] = value; break;
      case 10: this.ioReg[off] = value & 0x0f; break;
      case 11:
        this.ioReg[off] = (this.ioReg[off] & 0xfc) | (value & 0x03);
        break;
      case 14: { // OPA: keyboard strobe outputs
        const dda = this.ioReg[12];
        this.ioReg[14] = (value & dda) | (this.ioReg[14] & ~dda);
        this.kbMatrix = this.ioReg[14];
        break;
      }
      case 15: { // OPB
        const ddb = this.ioReg[13];
        this.ioReg[15] = (value & ddb) | (this.ioReg[15] & ~ddb);
        this.updateIrq();
        break;
      }
      case 8: // OPC: RTC lines (stub)
        this.ioReg[off] = value;
        this.rtcClock = (value >> 2) & 1;
        break;
      default:
        this.ioReg[off] = value;
    }
  }

  private portB(): number {
    let data = 0x08;
    data |= this.rtcTp << 5;
    data |= this.rtcDataOut << 6;
    if (this.onKey) data |= 0x80;
    return data;
  }

  private updateIrq(): void {
    const opb = (this.ioReg[15] & this.ioReg[13]) |
      (this.portB() & ~this.ioReg[13]);
    if ((opb & 0x80) && (this.ioReg[10] & 0x02)) this.cpu.raiseMi();
  }

  /** Keyboard matrix read through the CPU IN port (active low). */
  inPort(): number {
    let data = 0xff;
    for (let row = 0; row < 8; row++) {
      if (!(this.kbMatrix & (1 << row))) {
        for (const key of KEY_MATRIX[row]) {
          if (key && this.pressed.has(key.id)) data &= ~key.bit;
        }
      }
    }
    return data;
  }

  press(id: string): void {
    this.pressed.add(id);
    if (id === "ON") {
      this.onKey = true;
      // BFI sets the BF latch: VCC returns and execution resumes
      // where the OFF instruction stopped it, memory intact.
      this.cpu.bf = 1;
      this.powered = true;
      this.cpu.raiseNmi();
    }
    this.updateIrq();
  }
  release(id: string): void {
    this.pressed.delete(id);
    if (id === "ON") this.onKey = false;
  }

  private cyclesToTimer = 0;

  /** Execute one instruction, raising the periodic timer interrupt
   *  on schedule. The ROM scans the keyboard from the timer handler,
   *  so timer interrupts must keep coming for keys to register
   *  (debounce included), also while single-stepping in the debugger. */
  stepInstruction(): number {
    if (!this.powered) {
      // VCC cut: no execution, no timer. Emulated time still
      // passes so UI key holds measured in cycles can expire.
      this.cpu.cycles += 4;
      return 4;
    }
    if (this.cyclesToTimer <= 0) {
      this.cpu.raiseTimer();
      this.cyclesToTimer = 8192;
    }
    const bfBefore = this.cpu.bf;
    const used = this.cpu.step();
    // OFF instruction (FD 4C): BF 1->0 cuts VCC.
    if (bfBefore === 1 && this.cpu.bf === 0) this.powered = false;
    this.cyclesToTimer -= used;
    // RTC time-pulse roughly toggles at 64 Hz of emulated time.
    this.rtcTp = (this.cpu.cycles / (1300000 / 128)) & 1 ? 1 : 0;
    return used;
  }

  /** Run for a slice of emulated time; 1.3 MHz machine cycles. */
  runCycles(cycles: number): void {
    let done = 0;
    while (done < cycles && !this.cpu.illegalOpcode) {
      done += this.stepInstruction();
    }
  }

  /** LCD as 8 rows x 156 columns of 0/1 (row 7 is the annunciator row
   *  area in the driver mapping; the visible dot matrix is 7 rows). */
  lcdPixels(out?: Uint8Array): Uint8Array {
    const px = out ?? new Uint8Array(8 * 156);
    px.fill(0);
    for (let p = 0; p <= 1; p++) {
      for (let a = 0; a < 0x4e; a++) {
        const data = this.lcd[a + (p << 8)];
        for (let b = 0; b < 8; b++) {
          const bit = (data >> b) & 1;
          if (b < 4) {
            px[(b + 4 * (a & 1)) * 156 + (a >> 1) + 0x27 * p] = bit;
          } else {
            px[(b - 4 * (~a & 1)) * 156 + (a >> 1) + 0x4e + 0x27 * p] = bit;
          }
        }
      }
    }
    return px;
  }

  annunciators(): Record<string, boolean> {
    const a = this.lcd[0x4e];
    const b = this.lcd[0x4f];
    return {
      BUSY: !!(a & 1), SHIFT: !!(a & 2), SML: !!(a & 4),
      SMALL: !!(a & 8), III: !!(a & 16), II: !!(a & 32),
      I: !!(a & 64), DEF: !!(a & 128),
      DE: !!(b & 1), G: !!(b & 2), RAD: !!(b & 4),
      RESERVE: !!(b & 16), PRO: !!(b & 32), RUN: !!(b & 64),
    };
  }

  lcdTextDump(): string {
    const px = this.lcdPixels();
    let out = "";
    for (let y = 0; y < 8; y++) {
      let line = "";
      for (let x = 0; x < 156; x++) line += px[y * 156 + x] ? "#" : ".";
      out += line.replace(/\.+$/, "") + "\n";
    }
    return out;
  }
}

export type { KeyDef };
