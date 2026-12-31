// Bounded-change parameter redirect probe: an inlined
// function whose only poisoned write is a change with a
// proven in-bounds index (parameter interval from the
// call-site guard, known array length) lets its parameter
// read the argument variable directly; an unbounded poke
// keeps the slot copy.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all tests/redirect_change_probe.ts

const root = new URL("..", import.meta.url).pathname;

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
  "tests/redirect_change_probe.cazz",
]);
const asm = await Deno.readTextFile(`${root}tests/redirect_change_probe.asm`);
const clearAt = asm.indexOf("inline call clear");
const pokeAt = asm.indexOf("inline call poke-idx");
if (clearAt < 0 || pokeAt < 0) {
  throw new Error("clear/poke-idx not inlined as expected");
}
const clearAsm = asm.slice(clearAt, clearAt + 400);
if (!clearAsm.includes("argument 0 redirected")) {
  throw new Error(`bounded change did not redirect:\n${clearAsm}`);
}
if (!asm.includes("masked low byte of scalar")) {
  throw new Error("RMW other operand not in accumulator form");
}
const pokeAsm = asm.slice(pokeAt, pokeAt + 400);
if (!pokeAsm.includes("copied directly into parameter")) {
  throw new Error(`unbounded poke must keep the slot copy:\n${pokeAsm}`);
}
console.log("redirect_change_probe OK");
