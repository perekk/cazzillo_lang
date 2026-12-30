// Virtual-sprite oracle check: one probe program,
// one compile, one VICE warp run. The expected
// channel assignment is computed here from the
// probe scene (sort by VIC Y, first free channel,
// reuse when previous end + 2 <= next Y), the
// collision/flicker expectations from the scene
// geometry, independently of the library.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all tests/check_virtual_sprites.ts

const root = new URL("..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-vs-" });

async function run(cmd: string[]): Promise<string> {
  const p = new Deno.Command(cmd[0], {
    args: cmd.slice(1), cwd: root, stdout: "piped", stderr: "piped",
  });
  const out = await p.output();
  const text = new TextDecoder().decode(out.stdout) +
    new TextDecoder().decode(out.stderr);
  if (!out.success) throw new Error(`${cmd.join(" ")} failed:\n${text}`);
  return text;
}

await run([
  "deno", "run", "--allow-all", "cazz.ts", "c64", "compile",
  "tests/graphics_virtual_sprite_probe.cazz",
]);
const sym = await Deno.readTextFile(
  `${root}tests/graphics_virtual_sprite_probe.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in probe .sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/mem.bin`;
const child = new Deno.Command("xvfb-run", {
  args: [
    "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}tests/graphics_virtual_sprite_probe.prg`,
    "-initbreak", `0x${parseInt(endPrg[1], 16).toString(16)}`,
    "-limitcycles", "200000000",
    "-directory", viceDir,
  ],
  stdin: "piped", stdout: "piped", stderr: "piped",
}).spawn();
const writer = child.stdin.getWriter();
await writer.write(new TextEncoder().encode([
  "bank ram", `bsave "${dump}" 0 $0000 $ffff`, "quit", "",
].join("\n")));
await writer.close();
await child.output();
const mem = await Deno.readFile(dump);
if (mem.length < 65536) throw new Error("probe did not reach END_PRG");

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? " " + detail : ""}`);
  if (!ok) failures++;
}

// Probe scene, bitmap coordinates.
const scene: [number, number][] = [];
for (let i = 0; i < 12; i++) scene.push([16 + (i & 3) * 72, 8 + i * 15]);
scene[0] = [250, 20];
scene[1] = [254, 24];

// Mirror assignment: age all zero, sort by VIC Y
// then index; unused channel first, else first
// channel whose previous end + 2 <= Y.
const order = [...Array(12).keys()].sort((a, b) =>
  (scene[a][1] - scene[b][1]) || (a - b));
const assigned = new Array(12).fill(255);
const free = new Array(8).fill(0);
const used = new Array(8).fill(false);
const occupant = new Array(8).fill(255);
for (const v of order) {
  const y = scene[v][1] + 50;
  let chan = used.findIndex((u) => !u);
  if (chan < 0) chan = free.findIndex((f) => f + 2 <= y);
  if (chan >= 0) {
    assigned[v] = chan;
    used[chan] = true;
    free[chan] = Math.min(255, y + 21);
    occupant[chan] = v;
  }
}
const gotOrder = [...mem.slice(0xc480, 0xc480 + 12)];
const gotAssigned = [...mem.slice(0xc470, 0xc470 + 12)];
check("Y order", JSON.stringify(gotOrder) === JSON.stringify(order),
  `got ${gotOrder} want ${order}`);
check("channel assignment",
  JSON.stringify(gotAssigned) === JSON.stringify(assigned),
  `got ${gotAssigned} want ${assigned}`);

// Register copy at raster 240: final occupants.
for (let chan = 0; chan < 8; chan++) {
  const v = occupant[chan];
  const [x, y] = scene[v];
  const reg = (a: number) => mem[0xc400 + (a - 0xd000)];
  const ok = reg(0xd000 + chan * 2) === ((x + 24) & 255) &&
    reg(0xd001 + chan * 2) === ((y + 50) & 255) &&
    mem[0xc430 + chan] === 32 &&
    (reg(0xd027 + chan) & 15) === ((v + 1) & 15);
  check(`channel ${chan} shows virtual ${v}`, ok,
    `x=${reg(0xd000 + chan * 2)} y=${reg(0xd001 + chan * 2)} ` +
    `ptr=${mem[0xc430 + chan]} col=${reg(0xd027 + chan) & 15}`);
}
check("all channels enabled at raster 240", mem[0xc438] === 0xff,
  `$D015=${mem[0xc438].toString(16)}`);

// Collisions: 0 and 1 overlap, 2 over the filled
// background block, the rest isolated.
const coll = [...mem.slice(0xc450, 0xc450 + 12)];
const bg = [...mem.slice(0xc460, 0xc460 + 12)];
check("sprite-sprite collisions per virtual",
  JSON.stringify(coll) ===
    JSON.stringify([1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  `got ${coll}`);
check("sprite-background collisions per virtual",
  JSON.stringify(bg) ===
    JSON.stringify([0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  `got ${bg}`);

// Flicker rotation: 12 in one band.
const ma = mem[0xc440] | (mem[0xc441] << 8);
const mb = mem[0xc442] | (mem[0xc443] << 8);
const pop = (v: number) => [...Array(16)].filter((_, i) => v & (1 << i)).length;
check("flicker frame A shows 8", pop(ma) === 8, `mask=${ma.toString(16)}`);
check("flicker frame B shows 8", pop(mb) === 8, `mask=${mb.toString(16)}`);
check("flicker rotation covers all 12", (ma | mb) === 0xfff,
  `A=${ma.toString(16)} B=${mb.toString(16)}`);
check("flicker A rotates starved 8..11 in", ma === 0xf0f,
  `mask=${ma.toString(16)}`);
check("flicker B returns to virtual 0..7", mb === 0xff,
  `mask=${mb.toString(16)}`);

// Expand-y occupancy: row at y=40 is inside the
// 42-line span of the expanded row at y=0, so no
// reuse; at y=44 every channel is reused.
const ea = mem[0xc490] | (mem[0xc491] << 8);
const eb = mem[0xc492] | (mem[0xc493] << 8);
check("expand-y blocks reuse at y+40", ea === 0xff,
  `mask=${ea.toString(16)}`);
check("expand-y reuse allowed at y+44", eb === 0xffff,
  `mask=${eb.toString(16)}`);
const eAssigned = [...mem.slice(0xc494, 0xc494 + 16)];
check("expand-y row 2 reuses row 1 channels",
  eAssigned.every((c) => c < 8) &&
    [...Array(8).keys()].every(
      (ch) => eAssigned.filter((c) => c === ch).length === 2),
  `got ${eAssigned}`);
check("expand-y reaches $D017", mem[0xc4a4] === 0xff,
  `$D017=${mem[0xc4a4].toString(16)}`);

check("virtual-off returns low level", mem[0xc444] === 0b1000,
  `$D015=${mem[0xc444].toString(16)}`);
const blankLine = mem[0xc445] | (mem[0xc446] << 8);
// wait-blank auto-commits before returning, so the
// raster has moved past 251 by the commit cost;
// the flicker masks above prove the commit ran.
check("wait-blank auto-commits before returning",
  blankLine !== 251 && blankLine < 312,
  `raster=${blankLine}`);

if (failures > 0) {
  console.log(`${failures} check(s) failed`);
  Deno.exit(1);
}
console.log("all virtual sprite checks passed");
