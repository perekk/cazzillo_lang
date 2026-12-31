// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all bench/div-const/run.ts
const root = new URL("../..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-structfield-" });
const names = ["empty","read-number","read-byte","rw","inc-field","two-fields","arr-field","arr-two-fields","arr-alias","read-long","write-number","read-offset8"];
async function run(cmd: string[]): Promise<string> {
  const p = new Deno.Command(cmd[0], { args: cmd.slice(1), cwd: root, stdout: "piped", stderr: "piped" });
  const out = await p.output();
  const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
  if (!out.success) throw new Error(`${cmd.join(" ")} failed:\n${text}`);
  return text;
}
await run(["deno","run","--allow-all","cazz.ts","c64","compile","bench/struct-field/probe.cazz"]);
const sym = await Deno.readTextFile(`${root}bench/struct-field/probe.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
const dump = `${tmp}/probe.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: ["-a","x64sc","-console","-nativemonitor","-warp","-pal","-model","c64","-sounddev","dummy","-autostartprgmode","1","-autostart",`${root}bench/struct-field/probe.prg`,"-initbreak",`0x${parseInt(endPrg[1],16).toString(16)}`,"-limitcycles","900000000","-directory",Deno.env.get("CAZZ_VICE_DIRECTORY") ?? ""],
  stdin: "piped", stdout: "piped", stderr: "piped",
});
const child = vice.spawn();
const writer = child.stdin.getWriter();
await writer.write(new TextEncoder().encode(["bank ram",`bsave "${dump}" 0 $0000 $ffff`,"quit",""].join("\n")));
await writer.close();
await child.output();
const mem = await Deno.readFile(dump);
const totals = names.map((_,i)=>{const a=0xC800+4*i;return mem[a]+mem[a+1]*256+mem[a+2]*65536+mem[a+3]*16777216;});
const base = totals[0]/25000;
for (let i=0;i<names.length;i++) {
  const per = totals[i]/25000;
  console.log(`${names[i].padEnd(14)} ${per.toFixed(1).padStart(8)} grossi ${(per-base).toFixed(1).padStart(8)} netti`);
}
