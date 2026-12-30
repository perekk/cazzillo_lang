// Jacopo loop-audit: compile, VICE warp, CIA totals at $C800+4*n.
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all bench/loop-audit/run.ts
const root = new URL("../..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-loop-" });
const names = (await Deno.readTextFile(`${root}bench/loop-audit/names2.txt`))
  .trim().split("\n");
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
await run(["deno", "run", "--allow-all", "cazz.ts", "c64", "compile",
  "bench/loop-audit/probe2.cazz"]);
const sym = await Deno.readTextFile(`${root}bench/loop-audit/probe2.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
async function once(tag: string): Promise<number[]> {
  const dump = `${tmp}/${tag}.bin`;
  const vice = new Deno.Command("xvfb-run", {
    args: ["-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
      "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
      "-autostart", `${root}bench/loop-audit/probe2.prg`,
      "-initbreak", `0x${parseInt(endPrg![1], 16).toString(16)}`,
      "-limitcycles", "900000000",
      "-directory", Deno.env.get("CAZZ_VICE_DIRECTORY") ?? ""],
    stdin: "piped", stdout: "piped", stderr: "piped",
  });
  const child = vice.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(
    ["bank ram", `bsave "${dump}" 0 $0000 $ffff`, "quit", ""].join("\n")));
  await writer.close();
  const vo = await child.output();
  console.error(new TextDecoder().decode(vo.stderr).slice(-2000));
  const mem = await Deno.readFile(dump);
  return names.map((_, i) => {
    const a = 0xC800 + 4 * i;
    return mem[a] + mem[a + 1] * 256 + mem[a + 2] * 65536 +
      mem[a + 3] * 16777216;
  });
}
const r1 = await once("run1");
const r2 = await once("run2");
const base = (r1[0] + r2[0]) / 2 / 25000;
for (let i = 0; i < names.length; i++) {
  const per = (r1[i] + r2[i]) / 2 / 25000;
  const drift = Math.abs(r1[i] - r2[i]) / Math.max(1, r1[i]) * 100;
  console.log(`${names[i].padEnd(24)} ${per.toFixed(1).padStart(8)} grossi ${(per - base).toFixed(1).padStart(8)} netti  drift ${drift.toFixed(2)}%`);
}
