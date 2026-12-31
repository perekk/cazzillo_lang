// Test-zero peephole probe: LDA #0 / CMP zp / BCC is
// LDA zp / BNE when register, N and carry are proven dead
// on both branch paths; a carry consumer (ADC) or a
// register consumer (STA) on either path keeps the CMP.
//
// Run: deno run --allow-all tests/peephole_testzero_probe.ts

import { optimizeAsm } from "../src/backend6502.ts";

function check(name: string, asm: string[], want: string) {
  optimizeAsm(asm, "c64");
  const got = asm.join("\n");
  if (!got.includes(want)) {
    throw new Error(`${name}: expected ${JSON.stringify(want)} in:\n${got}`);
  }
  console.log(`${name} OK`);
}

// Sieve-bit shape: fallthrough redefines A/N/carry with
// LDA/ASL, target path reaches a compare that redefines
// N/carry after an LDA redefines A.
check("dead on both paths", [
  "LDA #0", "CMP R0", "BCC body", "JMP end", "body:",
  "LDA 152", "ASL", "STA R0", "JMP done", "end:",
  "INC 152", "LDA 153", "CMP #62", "done:", "RTS",
], "LDA R0 ; peephole: test-zero");

// Carry consumed on the fallthrough path: no transform.
check("carry live", [
  "LDA #0", "CMP R0", "BCC body", "ADC #1", "JMP done",
  "body:", "LDA #1", "CLC", "done:", "RTS",
], "CMP R0");

// Register consumed on the target path: no transform.
check("register live", [
  "LDA #0", "CMP R0", "BCC body", "LDA #1", "CLC",
  "JMP done", "body:", "STA R1", "CLC", "done:", "RTS",
], "CMP R0");

// Equality form: BCS after LDA #0/CMP is BEQ on the load.
check("equality form", [
  "LDA #0", "CMP R0", "BCS body", "LDA #1", "CLC",
  "JMP done", "body:", "LDA #2", "CLC", "done:", "RTS",
], "BEQ body");

// CMP #0 after a load drops when carry is dead.
check("cmp zero dropped", [
  "LDA R0", "CMP #0", "BNE body", "LDA #1", "CLC",
  "JMP done", "body:", "LDA #2", "CLC", "done:", "RTS",
], "; CMP #0 ; peephole: test-zero");
console.log("peephole_testzero_probe OK");
