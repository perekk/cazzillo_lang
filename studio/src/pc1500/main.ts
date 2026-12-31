// Sharp PC-1500 emulator page for Cazzillo Studio.
//
// The emulator sources in this directory (lh5801, machine,
// keyboard, rom, debug, inject, disasm, asm, romstore) are the
// PC-1500 emulator developed alongside the Studio; they are
// bundled by build.mjs into dist/pc1500.js and run in the
// emulator-pc1500.html iframe. No Sharp system ROM is bundled
// or hosted: the user loads their own dump in the browser,
// where it stays in IndexedDB (see romstore.ts).
//
// The Studio Run button compiles with the LH5801 backend and
// posts the flat binary here (cazzillo-sharp-run); this page
// injects it at the origin and runs it. Compiled programs
// write the LCD directly with interrupts disabled, so they
// run with or without a ROM loaded; BASIC needs the ROM.

import { assemble, formatListing } from "./asm.ts";
import { Debugger } from "./debug.ts";
import {
  hexDump,
  injectBinary,
  parseHexAddress,
  parseHexByte,
  peek,
  poke,
  restoreSnapshot,
  type Snapshot,
  takeSnapshot,
} from "./inject.ts";
import { PHYSICAL_ROWS } from "./keyboard.ts";
import { catchUpFactor, KeyQueue } from "./keyqueue.ts";
import { Pc1500 } from "./machine.ts";
import { inspectRom, ROM_SIZE } from "./rom.ts";
import { deleteStoredRom, loadStoredRom, saveRom } from "./romstore.ts";

const machine = new Pc1500();
const dbg = new Debugger(machine);
// Trace is opt-in (checkbox): disassembling every instruction
// makes frames miss realtime and dilates emulated time.
dbg.traceEnabled = false;
const $ = (id: string) => document.getElementById(id)!;
const canvas = $("lcd") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const status = $("status");
let lastStatus = "";
function setStatus(text: string): void {
  if (text === lastStatus) return;
  lastStatus = text;
  status.textContent = text;
}
// Last-resort surfacing: a browser-specific failure must
// never present as a blank LCD with no message.
addEventListener("error", (e) => {
  setStatus(`Emulator error: ${e.message} (details in the browser console).`);
});
addEventListener("unhandledrejection", (e) => {
  const r = e.reason as unknown;
  setStatus(
    `Emulator error: ${r instanceof Error ? r.message : r} ` +
      "(details in the browser console).",
  );
});
let running = false;
let hasRom = false;
let programRunning = false;
// PC just past the HLT sentinel a compiled program RTNs to
// (set on Studio Run below); the run loop stops there before
// the timer interrupt can wake the CPU past the sentinel.
let programHaltPc: number | undefined;
let last = performance.now();
let frameCount = 0;
let lastAnnText = "\0";
let lastBpSig = "\0";
// Incremental LCD draw: byte-compare against a cached copy (no
// string signature allocated per frame), reuse the pixel buffer,
// repaint only columns whose 7 pixels changed. A 936x42 canvas
// at 60 fps is trivial for a modern browser; the cost to avoid
// is DOM writes and allocations in the frame loop, not fillRect.
const lcdCache = new Uint8Array(0x200).fill(0xff);
let lcdCachePowered: boolean | null = null;
const pxCache = new Uint8Array(8 * 156);
const pxPrev = new Uint8Array(8 * 156).fill(0xff);
const annEl = $("annunciators");
const SX = canvas.width / 156;
const SY = canvas.height / 7;

function draw(): void {
  const powered = machine.powered;
  let changed = powered !== lcdCachePowered;
  if (!changed && powered) {
    for (let i = 0; i < 0x200; i++) {
      if (machine.lcd[i] !== lcdCache[i]) { changed = true; break; }
    }
  }
  if (!changed) return;
  lcdCachePowered = powered;
  lcdCache.set(machine.lcd);
  const px = powered ? machine.lcdPixels(pxCache) : pxCache.fill(0);
  for (let x = 0; x < 156; x++) {
    let colChanged = false;
    for (let y = 0; y < 7; y++) {
      if (px[y * 156 + x] !== pxPrev[y * 156 + x]) { colChanged = true; break; }
    }
    if (!colChanged) continue;
    ctx.fillStyle = "#9aa38f";
    ctx.fillRect(x * SX, 0, SX, canvas.height);
    ctx.fillStyle = "#23281f";
    for (let y = 0; y < 7; y++) {
      const v = px[y * 156 + x];
      pxPrev[y * 156 + x] = v;
      if (v) ctx.fillRect(x * SX + 0.5, y * SY + 0.5, SX - 1, SY - 1);
    }
  }
  const ann = machine.annunciators();
  const annText = powered
    ? Object.entries(ann).filter(([, v]) => v).map(([k]) => k).join("  ")
    : "OFF";
  if (annText !== lastAnnText) {
    lastAnnText = annText;
    annEl.textContent = annText;
  }
}

let lastRegs = "";
let lastTrace = "";
function refreshDebug(): void {
  const regs = dbg.registers();
  if (regs !== lastRegs) { lastRegs = regs; $("regs").textContent = regs; }
  const trace = dbg.traceText(30) || "—";
  if (trace !== lastTrace) { lastTrace = trace; $("trace").textContent = trace; }
  const bpSig = [...dbg.breakpoints].sort((a, b) => a - b).join(",");
  if (bpSig === lastBpSig) return;
  lastBpSig = bpSig;
  const list = $("bplist");
  list.textContent = "";
  for (const addr of [...dbg.breakpoints].sort((a, b) => a - b)) {
    const span = document.createElement("span");
    span.className = "bp";
    span.textContent = "$" + addr.toString(16).toUpperCase().padStart(4, "0") + " ×";
    span.title = "click to remove";
    span.addEventListener("click", () => {
      dbg.removeBreakpoint(addr);
      refreshDebug();
    });
    list.appendChild(span);
  }
}

function frame(now: number): void {
  try {
    frameBody(now);
  } catch (err) {
    // An exception here used to kill the rAF chain silently:
    // blank/frozen LCD, no message. Stop and say so.
    console.error("Sharp emulator frame failed:", err);
    running = false;
    programRunning = false;
    setStatus(
      `Emulator error: ${err instanceof Error ? err.message : err} ` +
        "(details in the browser console).",
    );
    parent.postMessage(
      { type: "cazzillo-sharp-finished", system: "sharp",
        stop: "emulator error" }, "*");
  }
  last = now;
  requestAnimationFrame(frame);
}

function frameBody(now: number): void {
  if (running && (hasRom || programRunning)) {
    // Cap dilated frames at 250 ms (was 100): below that the
    // machine ran permanently slower than realtime whenever the
    // browser frame rate sagged, and key lag accumulated.
    const elapsed = Math.min(now - last, 250);
    // While typed keys queue up, run emulated time up to 4x
    // faster: ROM-visible hold/gap timing is unchanged, wall
    // lag stops accumulating. BASIC only, never a compiled run.
    const factor = programRunning ? 1 : catchUpFactor(keyQueue.backlog);
    let budget = Math.floor(elapsed * 1300) * factor;
    let result = dbg.run(0);
    // Slice the run so key hold/gap transitions land within
    // ~12 ms of emulated time, not on frame boundaries.
    while (budget > 0) {
      const slice = Math.min(budget, 16384);
      result = dbg.run(slice, programRunning ? programHaltPc : undefined);
      budget -= slice;
      processKeyQueue();
      if (result.stop === "breakpoint" || result.stop === "illegal") break;
      if (programRunning && machine.cpu.halted) break;
    }
    draw();
    if (result.stop === "breakpoint") {
      running = false;
      setStatus(`Breakpoint at $${
        result.pc.toString(16).toUpperCase().padStart(4, "0")
      }: machine paused, use Single step or Run to breakpoint.`);
      refreshDebug();
    } else if (result.stop === "illegal") {
      running = false;
      programRunning = false;
      setStatus(machine.cpu.illegalOpcode ?? "opcode illegale");
      parent.postMessage(
        { type: "cazzillo-sharp-finished", system: "sharp",
          stop: "illegal opcode" }, "*");
      refreshDebug();
    } else if (programRunning && machine.cpu.halted) {
      // The compiled program RTNed to the HLT sentinel.
      running = false;
      programRunning = false;
      setStatus("Cazzillo program finished. Press Reset for BASIC.");
      parent.postMessage(
        { type: "cazzillo-sharp-finished", system: "sharp",
          stop: "returned" }, "*");
      refreshDebug();
    } else if (++frameCount % 60 === 0) {
      refreshDebug();
    }
  }
}

// Studio Run: inject the compiled binary at its origin and
// run it. The entry RTNs to a HLT sentinel at $4000 (below
// the origin, clear of the program's stacks at $40BE/$40FE);
// the caller stack is set up exactly as CALL &origin from
// BASIC would leave it.
window.addEventListener("message", (event) => {
  const data = event.data as {
    type?: string; system?: string; origin?: number;
    binary?: Uint8Array | number[];
  } | null;
  if (!data || data.type !== "cazzillo-sharp-run" ||
      data.system !== "sharp" || !data.binary) return;
  const origin = (data.origin ?? 0x4100) & 0xffff;
  const binary = data.binary instanceof Uint8Array
    ? data.binary : new Uint8Array(data.binary);
  const injected = injectBinary(machine, origin, binary);
  machine.write(0x4000, 0xfd);
  machine.write(0x4001, 0xb1);
  programHaltPc = 0x4002;
  machine.cpu.s = 0x47fe;
  machine.write(0x47ff, 0x40);
  machine.write(0x4800, 0x00);
  machine.cpu.p = origin;
  machine.cpu.halted = false;
  machine.cpu.illegalOpcode = null;
  dbg.trace = [];
  programRunning = true;
  running = true;
  $("norom").hidden = true;
  setStatus(`Cazzillo program running (${injected.written} bytes at $${
      origin.toString(16).toUpperCase()}).`);
  draw();
  refreshDebug();
});
// Tell the Studio the Sharp frame is alive (no ROM yet is a
// normal state: the page asks the user to load their dump).
parent.postMessage(
  { type: "cazzillo-emulator-started", system: "sharp" }, "*");
// Exposed for the headless smoke check.
(window as unknown as Record<string, unknown>).__pc1500 = {
  machine,
  get hasRom() { return hasRom; },
};
requestAnimationFrame(frame);

async function startWithRom(
  bytes: Uint8Array,
  name: string,
  verdict: string,
): Promise<void> {
  machine.loadRom(bytes);
  machine.reset();
  clearKeyQueue();
  dbg.trace = [];
  hasRom = true;
  running = true;
  $("norom").hidden = true;
  setStatus(`${name}: ${verdict} Press CL, then NEW0, ENTER.`);
  draw();
  refreshDebug();
}

async function handleRomFile(file: File): Promise<void> {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const info = await inspectRom(bytes);
    if (bytes.length !== ROM_SIZE) {
      setStatus(`${file.name}: ${info.verdict} SHA1 ${info.sha1}, CRC32 ${info.crc32}.`);
      return;
    }
    // Persistence is best-effort: a browser that refuses
    // IndexedDB (private window, storage policy) must not
    // stop the machine from starting with the loaded ROM.
    let saved = true;
    try {
      await saveRom({
        name: file.name,
        bytes: bytes.buffer.slice(0) as ArrayBuffer,
        sha1: info.sha1,
        crc32: info.crc32,
        savedAt: new Date().toISOString(),
      });
    } catch (err) {
      saved = false;
      console.error("Sharp ROM not saved to IndexedDB:", err);
    }
    parent.postMessage(
      { type: "cazzillo-sharp-rom", system: "sharp",
        sha1: info.sha1, crc32: info.crc32 }, "*");
    await startWithRom(
      bytes,
      file.name,
      `${info.verdict} (SHA1 ${info.sha1.slice(0, 12)}…, CRC32 ${info.crc32}; ` +
        (saved
          ? "saved in IndexedDB)"
          : "NOT saved: browser storage refused it, reload it next visit)"),
    );
  } catch (err) {
    // Never a blank LCD with no message: surface the failure.
    console.error("Sharp ROM load failed:", err);
    $("norom").hidden = false;
    setStatus(`ROM load failed: ${err instanceof Error ? err.message : err}`);
  }
}

// On startup: ROM from IndexedDB if present, else the no-ROM screen.
// Nothing is fetched from the server: the published build has no ROM.
loadStoredRom().then(async (stored) => {
  if (stored) {
    parent.postMessage(
      { type: "cazzillo-sharp-rom", system: "sharp",
        sha1: stored.sha1, crc32: stored.crc32 }, "*");
    await startWithRom(
      new Uint8Array(stored.bytes),
      stored.name,
      `ROM restored from browser storage ` +
        `(SHA1 ${stored.sha1.slice(0, 12)}…, CRC32 ${stored.crc32}).`,
    );
  } else {
    $("norom").hidden = false;
    setStatus("Waiting for the system ROM.");
    draw();
    refreshDebug();
  }
}).catch((err) => {
  console.error("Sharp ROM restore failed:", err);
  $("norom").hidden = false;
  setStatus(
    `Browser storage unavailable (${err instanceof Error ? err.message : err}): ` +
      "load the ROM manually.",
  );
  draw();
  refreshDebug();
});

$("romfile").addEventListener("change", async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (file) await handleRomFile(file);
});
$("romremove").addEventListener("click", async () => {
  await deleteStoredRom();
  parent.postMessage(
    { type: "cazzillo-sharp-rom", system: "sharp",
      sha1: null, crc32: null }, "*");
  hasRom = false;
  running = false;
  machine.rom = null;
  machine.reset();
  clearKeyQueue();
  $("norom").hidden = false;
  setStatus("ROM removed from browser storage.");
  draw();
  refreshDebug();
});
$("reset").addEventListener("click", () => {
  machine.reset();
  clearKeyQueue();
  dbg.trace = [];
  running = hasRom;
  draw();
  refreshDebug();
});
$("pause").addEventListener("click", () => {
  running = !running && hasRom;
  ($("pause") as HTMLButtonElement).textContent = running ? "Pause" : "Resume";
  refreshDebug();
});

// --- Debug panel ---------------------------------------------------
$("step").addEventListener("click", () => {
  running = false;
  dbg.step();
  draw();
  refreshDebug();
});
$("runbp").addEventListener("click", () => {
  const result = dbg.run(1300000 * 5);
  running = false;
  setStatus(result.stop === "breakpoint"
    ? `Breakpoint at $${result.pc.toString(16).toUpperCase().padStart(4, "0")} ` +
      `after ${result.cycles} cycles.`
    : `Execution stopped (${result.stop}) at $${
      result.pc.toString(16).toUpperCase().padStart(4, "0")
    } after ${result.cycles} cycles.`);
  draw();
  refreshDebug();
});
$("traceon").addEventListener("change", (e) => {
  dbg.traceEnabled = (e.target as HTMLInputElement).checked;
});
$("bpadd").addEventListener("click", () => {
  try {
    dbg.addBreakpoint(
      parseHexAddress(($("bpaddr") as HTMLInputElement).value),
    );
    refreshDebug();
  } catch (err) {
    setStatus(String(err));
  }
});
$("inject").addEventListener("click", async () => {
  const file = ($("injfile") as HTMLInputElement).files?.[0];
  if (!file) {
    setStatus("Choose the binary file to inject first.");
    return;
  }
  try {
    const addr = parseHexAddress(($("injaddr") as HTMLInputElement).value);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = injectBinary(machine, addr, bytes);
    let msg = `Injected ${result.written}/${result.length} bytes at $${
      addr.toString(16).toUpperCase().padStart(4, "0")
    }` + (result.ignored
      ? ` (${result.ignored} ignored: ROM or unmapped space)`
      : "") + ".";
    if (($("injrun") as HTMLInputElement).checked) {
      machine.cpu.p = addr;
      machine.cpu.halted = false;
      running = false;
      msg += " P set to the address, machine paused: Single step or Run.";
    }
    setStatus(msg);
    draw();
    refreshDebug();
  } catch (err) {
    setStatus(String(err));
  }
});
// --- Assembler panel -------------------------------------------------
let lastAsm: { origin: number; bytes: Uint8Array } | null = null;
$("assemble").addEventListener("click", () => {
  try {
    const origin = parseHexAddress(
      ($("asmorg") as HTMLInputElement).value,
    );
    const result = assemble(
      ($("asmsrc") as HTMLTextAreaElement).value,
      origin,
    );
    lastAsm = { origin: result.origin, bytes: result.bytes };
    const inj = injectBinary(machine, result.origin, result.bytes);
    $("asmlist").textContent = formatListing(result);
    let msg = `Assembled and injected ${inj.written}/${inj.length} bytes at $${
      result.origin.toString(16).toUpperCase().padStart(4, "0")
    }` + (inj.ignored
      ? ` (${inj.ignored} ignored: ROM or unmapped space)`
      : "") + ".";
    if (($("asmbp") as HTMLInputElement).checked) {
      dbg.addBreakpoint(result.origin);
      msg += " Breakpoint at the origin.";
    }
    if (($("asmjump") as HTMLInputElement).checked) {
      machine.cpu.p = result.origin;
      machine.cpu.halted = false;
      running = false;
      msg += " P set to the origin, machine paused: Single step or Run.";
    }
    setStatus(msg);
    draw();
    refreshDebug();
  } catch (err) {
    $("asmlist").textContent = String(err);
    setStatus(`Assembly failed: ${err}`);
  }
});
$("asmbin").addEventListener("click", () => {
  if (!lastAsm) {
    setStatus("Assemble first, then download the .bin.");
    return;
  }
  const blob = new Blob([lastAsm.bytes as BlobPart], {
    type: "application/octet-stream",
  });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `pc1500-${
    lastAsm.origin.toString(16).toUpperCase().padStart(4, "0")
  }.bin`;
  a.click();
  URL.revokeObjectURL(a.href);
});
$("peek").addEventListener("click", () => {
  try {
    const addr = parseHexAddress(($("peekaddr") as HTMLInputElement).value);
    $("peekval").textContent = "= $" +
      peek(machine, addr).toString(16).toUpperCase().padStart(2, "0");
  } catch (err) {
    setStatus(String(err));
  }
});
$("poke").addEventListener("click", () => {
  try {
    const addr = parseHexAddress(($("peekaddr") as HTMLInputElement).value);
    poke(machine, addr, parseHexByte(($("pokeval") as HTMLInputElement).value));
    setStatus(`Poked $${
      addr.toString(16).toUpperCase().padStart(4, "0")
    }.`);
    draw();
    refreshDebug();
  } catch (err) {
    setStatus(String(err));
  }
});
$("dump").addEventListener("click", () => {
  try {
    const addr = parseHexAddress(($("dumpaddr") as HTMLInputElement).value);
    $("dumpout").textContent = hexDump(machine, addr, 256);
  } catch (err) {
    setStatus(String(err));
  }
});
$("snapsave").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(takeSnapshot(machine))], {
    type: "application/json",
  });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "pc1500-snapshot.json";
  a.click();
  URL.revokeObjectURL(a.href);
});
$("snapfile").addEventListener("change", async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    const snap = JSON.parse(await file.text()) as Snapshot;
    restoreSnapshot(machine, snap);
    running = false;
    setStatus(`Snapshot loaded (${snap.savedAt}), machine paused.`);
    draw();
    refreshDebug();
  } catch (err) {
    setStatus(`Snapshot not loaded: ${err}`);
  }
});


// Key presses go through the serialising queue (see keyqueue.ts):
// minimum hold and release gap in emulated cycles, however fast
// the user clicks, or the ROM misses MODE after ENTER entirely.
const keyQueue = new KeyQueue(machine);
function pressKey(id: string): void {
  keyQueue.press(id);
  if (!machine.powered && id !== "ON") {
    setStatus("Machine off: press ON to switch back on, memory intact.");
  } else if (programRunning && machine.cpu.halted && machine.powered) {
    setStatus("Machine halted: press Reset to return to BASIC. MODE and the other keys act on BASIC, so they do nothing until then.");
  }
}
function releaseKey(id: string): void { keyQueue.release(id); }
function clearKeyQueue(): void { keyQueue.clear(); }
function processKeyQueue(): void { keyQueue.process(); }

// Clickable keyboard in the physical faceplate layout.
const kb = $("keyboard");
for (const row of PHYSICAL_ROWS) {
  const div = document.createElement("div");
  div.className = "row";
  for (const key of row) {
    const b = document.createElement("button");
    b.className = "key " + (key.kind ?? "");
    b.style.flex = `${key.w ?? 1} 1 0`;
    b.title = key.id;
    if (key.sub) {
      const s = document.createElement("span");
      s.className = "sub"; s.textContent = key.sub; b.appendChild(s);
    }
    const t = document.createElement("span");
    t.textContent = key.label; b.appendChild(t);
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault(); pressKey(key.id);
    });
    const release = () => releaseKey(key.id);
    b.addEventListener("pointerup", release);
    b.addEventListener("pointerleave", release);
    div.appendChild(b);
  }
  kb.appendChild(div);
}

// Physical keyboard mapping (ignored while typing in debug inputs).
const KEYMAP: Record<string, string> = {
  Enter: "ENTER", Backspace: "CL", Delete: "CL", " ": "SPACE",
  ArrowUp: "UP", ArrowDown: "DOWN", ArrowLeft: "LEFT",
  ArrowRight: "RIGHT", Shift: "SHIFT", Home: "MODE",
  F1: "!", F2: '"', F3: "#", F4: "$", F5: "%", F6: "&",
  F7: "RCL", F8: "RSV", F10: "ON", F11: "OFF",
};
function mapKey(e: KeyboardEvent): string | null {
  const tag = (e.target as HTMLElement).tagName;
  if (tag === "INPUT" || tag === "TEXTAREA") return null;
  if (KEYMAP[e.key]) return KEYMAP[e.key];
  if (/^[a-zA-Z0-9]$/.test(e.key)) return e.key.toUpperCase();
  if ([".", "-", "+", "*", "/", "(", ")", "="].includes(e.key)) return e.key;
  return null;
}
addEventListener("keydown", (e) => {
  if (e.repeat) return;
  const id = mapKey(e);
  if (id) { e.preventDefault(); pressKey(id); }
});
addEventListener("keyup", (e) => {
  const id = mapKey(e);
  if (id) releaseKey(id);
});
