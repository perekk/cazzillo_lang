// Studio Sharp ROM identification must not depend on
// crypto.subtle: browsers without a secure context (plain
// http, file://, some Firefox setups) have no subtle, and
// the ROM load used to die silently on a blank LCD.
import { crc32, inspectRom, ROM_SIZE, sha1Hex } from "../studio/src/pc1500/rom.ts";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
}

const bytes = new Uint8Array(ROM_SIZE);
for (let i = 0; i < ROM_SIZE; i++) bytes[i] = (i * 37 + 11) & 0xff;

const info = await inspectRom(bytes);
assert(info.crc32 === crc32(bytes), "crc32 reported");
assert(info.sha1.length === 40, "sha1 present with subtle");
assert(!info.knownA03, "synthetic ROM is not A03");

const realCrypto = globalThis.crypto;
Object.defineProperty(globalThis, "crypto", {
  value: {},
  configurable: true,
});
try {
  assert(await sha1Hex(bytes) === "", "sha1 empty without subtle");
  const info2 = await inspectRom(bytes);
  assert(info2.sha1 === "", "inspectRom survives without subtle");
  assert(info2.crc32 === info.crc32, "crc32 unchanged without subtle");
  assert(info2.verdict.length > 0, "verdict still produced");
} finally {
  Object.defineProperty(globalThis, "crypto", {
    value: realCrypto,
    configurable: true,
  });
}
console.log("sharp_studio_rom_probe: ALL OK");
