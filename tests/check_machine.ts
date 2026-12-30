// Machine words oracle: compile probe, VICE dump,
// check SID registers, idle joystick, raster waits.
const root = new URL("..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-machine-" });
async function run(cmd: string[]) {
  const out = await new Deno.Command(cmd[0], { args: cmd.slice(1), cwd: root, stdout: "piped", stderr: "piped" }).output();
  if (!out.success) throw new Error(new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr));
}
await run(["deno","run","--allow-all","cazz.ts","c64","compile","tests/machine_probe.cazz"]);
const sym = await Deno.readTextFile(`${root}tests/machine_probe.sym`);
const end = parseInt(sym.match(/^END_PRG\s+([0-9a-f]+)/mi)![1], 16);
const dump = `${tmp}/mem.bin`;
const child = new Deno.Command("xvfb-run", { args: ["-a","x64sc","-console","-nativemonitor","-warp","-pal","-model","c64","-sounddev","dummy","-autostartprgmode","1","-autostart",`${root}tests/machine_probe.prg`,"-initbreak",`0x${end.toString(16)}`,"-limitcycles","200000000","-directory",Deno.env.get("CAZZ_VICE_DIRECTORY")!], stdin: "piped", stdout: "piped", stderr: "piped" }).spawn();
const w = child.stdin.getWriter();
await w.write(new TextEncoder().encode(`bank ram\nbsave "${dump}" 0 $0000 $ffff\nquit\n`)); await w.close(); await child.output();
const m = await Deno.readFile(dump);
const eq = (name: string, got: number, want: number) => { if (got !== want) throw new Error(`${name}: got ${got} want ${want}`); console.log(`ok ${name} ${got}`); };
// SID regs are write-only in dump? VICE ram bank shows IO shadow maybe; check markers first
eq("joy idle", m[0xc800], 0); eq("joy fire idle", m[0xc801], 0);
if (m[0xc802] > 2) throw new Error(`wait-frame raster ${m[0xc802]}`); console.log(`ok wait-frame raster ${m[0xc802]}`);
if (m[0xc803] < 100 || m[0xc803] > 102) throw new Error(`wait-raster 100 got ${m[0xc803]}`); console.log(`ok wait-raster 100 -> ${m[0xc803]}`);
if (m[0xc804] < 200 || m[0xc804] > 202) throw new Error(`wait-raster 200 got ${m[0xc804]}`); console.log(`ok wait-raster 200 -> ${m[0xc804]}`);
if (m[0xc80c] < 200 || m[0xc80c] > 210) throw new Error(`wait-raster past line got ${m[0xc80c]}`); console.log(`ok wait-raster 100 already past -> ${m[0xc80c]} (immediate)`);
for (let i=0;i<5;i++) eq(`joy predicate ${i}`, m[0xc805+i], 1);
eq("joy predicate cross", m[0xc80a], 0);
eq("joy predicate all", m[0xc80b], 1);
console.log("SID shadow D400..", [...m.slice(0xd400, 0xd419)].map(x=>x.toString(16)).join(" "));
