// Micro-benchmark aritmetica mista: compila, VICE warp,
// legge totali CIA2 dal dump RAM. Due corse devono
// concordare entro 0.5% per riga (display acceso, furto
// VIC incluso come nella suite Oscar).
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all bench/arith-mixed/run.ts
const root = new URL("../..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-arith-" });
const names = [
  "loop vuoto", "Number*Byte", "Byte*Number",
  "Number*Number piccoli", "Number*Number grandi",
  "Number+Byte", "Number+Number", "Number-Byte",
  "row shl5+shl3", "Byte*40", "catena indirizzo",
  "Number shl 5", "Number band fff8", "i*40 loop",
  "Number*40", "Byte+Number", "Byte-Number",
];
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
  "bench/arith-mixed/arith_bench.cazz"]);
const sym = await Deno.readTextFile(`${root}bench/arith-mixed/arith_bench.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
async function once(tag: string): Promise<number[]> {
  const dump = `${tmp}/${tag}.bin`;
  const vice = new Deno.Command("xvfb-run", {
    args: ["-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
      "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
      "-autostart", `${root}bench/arith-mixed/arith_bench.prg`,
      "-initbreak", `0x${parseInt(endPrg![1], 16).toString(16)}`,
      "-limitcycles", "200000000",
      "-directory", Deno.env.get("CAZZ_VICE_DIRECTORY") ?? ""],
    stdin: "piped", stdout: "piped", stderr: "piped",
  });
  const child = vice.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(
    ["bank ram", `bsave "${dump}" 0 $0000 $ffff`, "quit", ""].join("\n")));
  await writer.close();
  await child.output();
  const mem = await Deno.readFile(dump);
  const rows: number[] = [];
  for (let i = 0; i < names.length; i++) {
    const a = 0xC800 + 4 * i;
    rows.push(mem[a] + mem[a + 1] * 256 + mem[a + 2] * 65536 +
      mem[a + 3] * 16777216);
  }
  const accs = names.map((_, i) =>
    mem[0xC880 + 2 * i] + mem[0xC881 + 2 * i] * 256);
  console.log(`${tag} acc: ${accs.join(" ")}`);
  return rows;
}
const r1 = await once("run1");
const r2 = await once("run2");
for (let i = 0; i < names.length; i++) {
  const per = (r1[i] + r2[i]) / 2 / 10000;
  const drift = Math.abs(r1[i] - r2[i]) / Math.max(1, r1[i]) * 100;
  console.log(`${names[i].padEnd(24)} ${per.toFixed(1).padStart(8)} cicli/iter  drift ${drift.toFixed(2)}%`);
}
