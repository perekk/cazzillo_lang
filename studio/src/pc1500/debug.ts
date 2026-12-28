// Debugger: breakpoints, single step, run-to-breakpoint, trace ring
// with disassembly, register dump. Wraps the machine so the web UI
// and headless probes share exactly the same behaviour.

import { disassemble, formatDisasm } from "./disasm.ts";
import { FLAG_C, FLAG_H, FLAG_IE, FLAG_V, FLAG_Z } from "./lh5801.ts";
import type { Pc1500 } from "./machine.ts";

export interface TraceEntry {
  addr: number;
  text: string;
  cycles: number;
}

export type RunStop = "cycles" | "breakpoint" | "illegal" | "halted";

export interface RunResult {
  stop: RunStop;
  cycles: number;
  pc: number;
}

const hex2 = (v: number) => v.toString(16).toUpperCase().padStart(2, "0");
const hex4 = (v: number) => v.toString(16).toUpperCase().padStart(4, "0");

export class Debugger {
  breakpoints = new Set<number>();
  traceEnabled = true;
  traceLimit = 200;
  trace: TraceEntry[] = [];

  constructor(private machine: Pc1500) {}

  addBreakpoint(addr: number): void {
    this.breakpoints.add(addr & 0xffff);
  }
  removeBreakpoint(addr: number): void {
    this.breakpoints.delete(addr & 0xffff);
  }
  toggleBreakpoint(addr: number): boolean {
    const a = addr & 0xffff;
    if (this.breakpoints.has(a)) {
      this.breakpoints.delete(a);
      return false;
    }
    this.breakpoints.add(a);
    return true;
  }

  /** Disassembly of the instruction at the current PC. */
  currentInstruction(): string {
    return formatDisasm(
      disassemble(this.machine.cpu.p, (a) => this.machine.read(a)),
    );
  }

  /** Execute exactly one instruction (timer interrupts included). */
  step(): number {
    const cpu = this.machine.cpu;
    if (this.traceEnabled) {
      const d = disassemble(cpu.p, (a) => this.machine.read(a));
      this.trace.push({
        addr: cpu.p,
        text: formatDisasm(d),
        cycles: cpu.cycles,
      });
      if (this.trace.length > this.traceLimit) this.trace.shift();
    }
    return this.machine.stepInstruction();
  }

  /**
   * Run until a breakpoint, an illegal opcode, or the cycle budget.
   * Resuming from a breakpoint steps over it first, so "run" does
   * not immediately stop again on the same address.
   *
   * haltPc, when given, is the PC just past a sentinel HLT that
   * means "program finished": stop there instead of stepping on.
   * Without this the periodic timer interrupt wakes the CPU from
   * the sentinel HLT inside the same run slice (the compiled
   * program returns with interrupts enabled), the ROM handler
   * RTIs to the bytes past the sentinel, and execution wanders
   * into garbage -- the beep-only compact program died with an
   * illegal opcode at $0000 this way, while a variant that
   * printed afterwards happened to reach the HLT at a timer
   * phase where the slice ended first. BASIC idle HLTs at other
   * PCs are not affected: they still wait for the timer.
   */
  run(maxCycles: number, haltPc?: number): RunResult {
    const cpu = this.machine.cpu;
    let done = 0;
    if (this.breakpoints.has(cpu.p) && !cpu.illegalOpcode) {
      done += this.step();
    }
    while (done < maxCycles) {
      if (cpu.illegalOpcode) {
        return { stop: "illegal", cycles: done, pc: cpu.p };
      }
      if (haltPc !== undefined && cpu.halted && cpu.p === haltPc) {
        return { stop: "halted", cycles: done, pc: cpu.p };
      }
      if (this.breakpoints.has(cpu.p)) {
        return { stop: "breakpoint", cycles: done, pc: cpu.p };
      }
      done += this.step();
    }
    return {
      stop: cpu.halted ? "halted" : "cycles",
      cycles: done,
      pc: cpu.p,
    };
  }

  registers(): string {
    const c = this.machine.cpu;
    const flag = (bit: number, name: string) =>
      (c.t & bit) ? name : name.toLowerCase();
    const flags = [
      flag(FLAG_H, "H"), flag(FLAG_V, "V"), flag(FLAG_Z, "Z"),
      flag(FLAG_IE, "IE"), flag(FLAG_C, "C"),
    ].join(" ");
    return [
      `P=${hex4(c.p)} S=${hex4(c.s)} U=${hex4(c.u)} X=${hex4(c.x)} ` +
      `Y=${hex4(c.y)}`,
      `A=${hex2(c.a)} T=${hex2(c.t)} [${flags}] TM=${c.tm} ` +
      `BF=${c.bf} DP=${c.dp} PU=${c.pu} PV=${c.pv}`,
      `cicli=${c.cycles} halted=${c.halted}` +
      (c.illegalOpcode ? ` illegal=${c.illegalOpcode}` : ""),
      `prossima: ${this.currentInstruction()}`,
    ].join("\n");
  }

  traceText(last = 30): string {
    return this.trace.slice(-last)
      .map((e) => `${e.text}   ; @${e.cycles}`)
      .join("\n");
  }
}
