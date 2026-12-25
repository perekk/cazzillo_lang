// Code injection and memory tools: load a binary at a chosen
// address, peek/poke, hex dump, RAM snapshots. The snapshot format
// is documented in the README; a future Cazzillo LH5801 backend can
// deposit its output with injectBinary() (or the web file picker)
// and run it, typically by jumping to it from BASIC with CALL or by
// setting P in the debugger.

import type { Pc1500 } from "./machine.ts";

/** Parse "$4100", "0x4100", "&4100" (PC-1500 BASIC style) or "4100". */
export function parseHexAddress(text: string): number {
  const cleaned = text.trim().replace(/^(\$|0x|&)/i, "");
  if (!/^[0-9a-fA-F]{1,4}$/.test(cleaned)) {
    throw new Error(`indirizzo esadecimale non valido: "${text}"`);
  }
  return parseInt(cleaned, 16) & 0xffff;
}

export function parseHexByte(text: string): number {
  const cleaned = text.trim().replace(/^(\$|0x|&)/i, "");
  if (!/^[0-9a-fA-F]{1,2}$/.test(cleaned)) {
    throw new Error(`byte esadecimale non valido: "${text}"`);
  }
  return parseInt(cleaned, 16) & 0xff;
}

export interface InjectResult {
  address: number;
  length: number;
  /** Bytes that landed in writable RAM/LCD space. */
  written: number;
  /** Bytes aimed at ROM or unmapped space, ignored by the machine. */
  ignored: number;
}

/** Deposit bytes into memory starting at `address` (wraps at FFFF). */
export function injectBinary(
  machine: Pc1500,
  address: number,
  bytes: Uint8Array,
): InjectResult {
  let written = 0;
  let ignored = 0;
  for (let i = 0; i < bytes.length; i++) {
    const addr = (address + i) & 0xffff;
    machine.write(addr, bytes[i]);
    // Writable space is RAM/LCD 4000-7FFF; ROM and unmapped space
    // silently ignore writes in the machine, count them here.
    if (addr >= 0x4000 && addr < 0x8000) written++;
    else ignored++;
  }
  return { address, length: bytes.length, written, ignored };
}

export function peek(machine: Pc1500, address: number): number {
  return machine.read(address & 0xffff);
}

export function poke(machine: Pc1500, address: number, value: number): void {
  const addr = address & 0xffff;
  if (addr >= 0xc000) {
    throw new Error(
      `poke a $${addr.toString(16).toUpperCase()}: è ROM, non si scrive`,
    );
  }
  machine.write(addr, value & 0xff);
}

/** Classic hex dump: 16 bytes per line with ASCII gutter. */
export function hexDump(
  machine: Pc1500,
  start: number,
  length = 256,
): string {
  const lines: string[] = [];
  for (let off = 0; off < length; off += 16) {
    const addr = (start + off) & 0xffff;
    const bytes: number[] = [];
    for (let i = 0; i < 16 && off + i < length; i++) {
      bytes.push(machine.read((addr + i) & 0xffff));
    }
    const hex = bytes.map((b) =>
      b.toString(16).toUpperCase().padStart(2, "0")
    ).join(" ").padEnd(47);
    const ascii = bytes.map((b) =>
      b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "."
    ).join("");
    lines.push(
      `${addr.toString(16).toUpperCase().padStart(4, "0")}  ${hex}  ${ascii}`,
    );
  }
  return lines.join("\n");
}

// --- Snapshots -----------------------------------------------------
// JSON, format "pc1500-snapshot" version 1:
//   { format, version, savedAt, cpu: {p,s,u,x,y,a,t,tm,bf,dp,pu,pv,
//     cycles}, ram4000: base64 of 4000-7FFF (16 KB), lcd: base64 of
//     the 512-byte LCD driver RAM }
// The ROM is never part of a snapshot.

export interface Snapshot {
  format: "pc1500-snapshot";
  version: 1;
  savedAt: string;
  cpu: Record<string, number>;
  ram4000: string;
  lcd: string;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function fromBase64(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function takeSnapshot(machine: Pc1500): Snapshot {
  const c = machine.cpu;
  return {
    format: "pc1500-snapshot",
    version: 1,
    savedAt: new Date().toISOString(),
    cpu: {
      p: c.p, s: c.s, u: c.u, x: c.x, y: c.y, a: c.a, t: c.t,
      tm: c.tm, bf: c.bf, dp: c.dp, pu: c.pu, pv: c.pv, cycles: c.cycles,
    },
    ram4000: toBase64(machine.ram.subarray(0x4000, 0x8000)),
    lcd: toBase64(machine.lcd),
  };
}

export function restoreSnapshot(machine: Pc1500, snap: Snapshot): void {
  if (snap.format !== "pc1500-snapshot" || snap.version !== 1) {
    throw new Error("unrecognised snapshot format");
  }
  const ram = fromBase64(snap.ram4000);
  const lcd = fromBase64(snap.lcd);
  if (ram.length !== 0x4000 || lcd.length !== 0x200) {
    throw new Error("snapshot con dimensioni RAM/LCD errate");
  }
  machine.ram.set(ram, 0x4000);
  machine.lcd.set(lcd);
  const c = machine.cpu;
  c.p = snap.cpu.p & 0xffff;
  c.s = snap.cpu.s & 0xffff;
  c.u = snap.cpu.u & 0xffff;
  c.x = snap.cpu.x & 0xffff;
  c.y = snap.cpu.y & 0xffff;
  c.a = snap.cpu.a & 0xff;
  c.t = snap.cpu.t & 0xff;
  c.tm = snap.cpu.tm ?? 0;
  c.bf = snap.cpu.bf ?? 0;
  c.dp = snap.cpu.dp ?? 0;
  c.pu = snap.cpu.pu ?? 0;
  c.pv = snap.cpu.pv ?? 0;
  c.cycles = snap.cpu.cycles ?? 0;
  c.halted = false;
  c.illegalOpcode = null;
}
