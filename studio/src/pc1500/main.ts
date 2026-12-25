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
// There is no Cazzillo LH5801 backend yet: this target exists
// so the machine can be tried by pressing its keys. Run in the
// Studio says so instead of compiling.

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
import { KEY_MATRIX } from "./keyboard.ts";
import { Pc1500 } from "./machine.ts";
import { inspectRom, ROM_SIZE } from "./rom.ts";
import { deleteStoredRom, loadStoredRom, saveRom } from "./romstore.ts";

const machine = new Pc1500();
const dbg = new Debugger(machine);
const $ = (id: string) => document.getElementById(id)!;
const canvas = $("lcd") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const status = $("status");
let running = false;
let hasRom = false;
let last = performance.now();
let frameCount = 0;

function draw(): void {
  const px = machine.lcdPixels();
  ctx.fillStyle = "#9aa38f";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#23281f";
  const sx = canvas.width / 156;
  const sy = canvas.height / 7;
  for (let y = 0; y < 7; y++) {
    for (let x = 0; x < 156; x++) {
      if (px[y * 156 + x]) ctx.fillRect(x * sx + 0.5, y * sy + 0.5, sx - 1, sy - 1);
    }
  }
  const ann = machine.annunciators();
  $("annunciators").textContent = Object.entries(ann)
    .filter(([, v]) => v).map(([k]) => k).join("  ");
}

function refreshDebug(): void {
  $("regs").textContent = dbg.registers();
  $("trace").textContent = dbg.traceText(30) || "—";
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
  if (running && hasRom) {
    const elapsed = Math.min(now - last, 100);
    const result = dbg.run(Math.floor(elapsed * 1300));
    draw();
    if (result.stop === "breakpoint") {
      running = false;
      status.textContent = `Breakpoint at $${
        result.pc.toString(16).toUpperCase().padStart(4, "0")
      }: machine paused, use Single step or Run to breakpoint.`;
      refreshDebug();
    } else if (result.stop === "illegal") {
      running = false;
      status.textContent = machine.cpu.illegalOpcode ?? "opcode illegale";
      refreshDebug();
    } else if (++frameCount % 15 === 0) {
      refreshDebug();
    }
  }
  last = now;
  requestAnimationFrame(frame);
// Tell the Studio the Sharp frame is alive (no ROM yet is a
// normal state: the page asks the user to load their dump).
parent.postMessage(
  { type: "cazzillo-emulator-started", system: "sharp" }, "*");
// Exposed for the headless smoke check.
(window as unknown as Record<string, unknown>).__pc1500 = {
  machine,
  get hasRom() { return hasRom; },
};
}
requestAnimationFrame(frame);

async function startWithRom(
  bytes: Uint8Array,
  name: string,
  verdict: string,
): Promise<void> {
  machine.loadRom(bytes);
  machine.reset();
  dbg.trace = [];
  hasRom = true;
  running = true;
  $("norom").hidden = true;
  status.textContent =
    `${name}: ${verdict} Press CL, then NEW0, ENTER.`;
  draw();
  refreshDebug();
}

async function handleRomFile(file: File): Promise<void> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const info = await inspectRom(bytes);
  if (bytes.length !== ROM_SIZE) {
    status.textContent =
      `${file.name}: ${info.verdict} SHA1 ${info.sha1}, CRC32 ${info.crc32}.`;
    return;
  }
  await saveRom({
    name: file.name,
    bytes: bytes.buffer.slice(0) as ArrayBuffer,
    sha1: info.sha1,
    crc32: info.crc32,
    savedAt: new Date().toISOString(),
  });
  await startWithRom(
    bytes,
    file.name,
    `${info.verdict} (SHA1 ${info.sha1.slice(0, 12)}…, CRC32 ${info.crc32}; ` +
      `saved in IndexedDB)`,
  );
}

// On startup: ROM from IndexedDB if present, else the no-ROM screen.
// Nothing is fetched from the server: the published build has no ROM.
loadStoredRom().then(async (stored) => {
  if (stored) {
    await startWithRom(
      new Uint8Array(stored.bytes),
      stored.name,
      `ROM restored from browser storage ` +
        `(SHA1 ${stored.sha1.slice(0, 12)}…, CRC32 ${stored.crc32}).`,
    );
  } else {
    $("norom").hidden = false;
    status.textContent = "Waiting for the system ROM.";
    draw();
    refreshDebug();
  }
}).catch(() => {
  $("norom").hidden = false;
  status.textContent = "Browser storage unavailable: load the ROM manually.";
});

$("romfile").addEventListener("change", async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (file) await handleRomFile(file);
});
$("romremove").addEventListener("click", async () => {
  await deleteStoredRom();
  hasRom = false;
  running = false;
  machine.rom = null;
  machine.reset();
  $("norom").hidden = false;
  status.textContent = "ROM removed from browser storage.";
  draw();
  refreshDebug();
});
$("reset").addEventListener("click", () => {
  machine.reset();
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
  status.textContent = result.stop === "breakpoint"
    ? `Breakpoint at $${result.pc.toString(16).toUpperCase().padStart(4, "0")} ` +
      `after ${result.cycles} cycles.`
    : `Execution stopped (${result.stop}) at $${
      result.pc.toString(16).toUpperCase().padStart(4, "0")
    } after ${result.cycles} cycles.`;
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
    status.textContent = String(err);
  }
});
$("inject").addEventListener("click", async () => {
  const file = ($("injfile") as HTMLInputElement).files?.[0];
  if (!file) {
    status.textContent = "Choose the binary file to inject first.";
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
    status.textContent = msg;
    draw();
    refreshDebug();
  } catch (err) {
    status.textContent = String(err);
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
    status.textContent = msg;
    draw();
    refreshDebug();
  } catch (err) {
    $("asmlist").textContent = String(err);
    status.textContent = `Assembly failed: ${err}`;
  }
});
$("asmbin").addEventListener("click", () => {
  if (!lastAsm) {
    status.textContent = "Assemble first, then download the .bin.";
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
    status.textContent = String(err);
  }
});
$("poke").addEventListener("click", () => {
  try {
    const addr = parseHexAddress(($("peekaddr") as HTMLInputElement).value);
    poke(machine, addr, parseHexByte(($("pokeval") as HTMLInputElement).value));
    status.textContent = `Poked $${
      addr.toString(16).toUpperCase().padStart(4, "0")
    }.`;
    draw();
    refreshDebug();
  } catch (err) {
    status.textContent = String(err);
  }
});
$("dump").addEventListener("click", () => {
  try {
    const addr = parseHexAddress(($("dumpaddr") as HTMLInputElement).value);
    $("dumpout").textContent = hexDump(machine, addr, 256);
  } catch (err) {
    status.textContent = String(err);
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
    status.textContent = `Snapshot loaded (${snap.savedAt}), machine paused.`;
    draw();
    refreshDebug();
  } catch (err) {
    status.textContent = `Snapshot not loaded: ${err}`;
  }
});

// Clickable keyboard, laid out by matrix rows.
const kb = $("keyboard");
for (const row of KEY_MATRIX) {
  const div = document.createElement("div");
  div.className = "row";
  for (const key of row) {
    const b = document.createElement("button");
    b.textContent = key.label;
    b.addEventListener("pointerdown", () => machine.press(key.id));
    b.addEventListener("pointerup", () => machine.release(key.id));
    b.addEventListener("pointerleave", () => machine.release(key.id));
    div.appendChild(b);
  }
  kb.appendChild(div);
}
const onBtn = document.createElement("button");
onBtn.textContent = "ON/BREAK";
onBtn.addEventListener("pointerdown", () => machine.press("ON"));
onBtn.addEventListener("pointerup", () => machine.release("ON"));
kb.appendChild(onBtn);

// Physical keyboard mapping (ignored while typing in debug inputs).
const KEYMAP: Record<string, string> = {
  Enter: "ENTER", Backspace: "CL", Delete: "CL", " ": "SPACE",
  ArrowUp: "UP", ArrowDown: "DOWN", ArrowLeft: "LEFT",
  ArrowRight: "RIGHT", Shift: "SHIFT", Home: "MODE",
  F1: "F1", F2: "F2", F3: "F3", F4: "F4", F5: "F5", F6: "F6",
  F7: "RCL", F8: "ST", F10: "ON", F11: "OFF",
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
  const id = mapKey(e);
  if (id) { e.preventDefault(); machine.press(id); }
});
addEventListener("keyup", (e) => {
  const id = mapKey(e);
  if (id) machine.release(id);
});
