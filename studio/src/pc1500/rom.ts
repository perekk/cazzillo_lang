// System ROM identification. The ROM itself is never bundled with
// this emulator: the user supplies their own dump in the browser,
// where it stays in IndexedDB on their machine.

export const ROM_SIZE = 16384;
/** Known values for the Sharp PC-1500 system ROM revision A03. */
export const KNOWN_ROM_SHA1 = "4bf748ba4d7c2b7cd7da7f3fdefcdd2e4cd41c4e";
export const KNOWN_ROM_CRC32 = "d480b50d";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (const b of bytes) crc = CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

export async function sha1Hex(bytes: Uint8Array): Promise<string> {
  // crypto.subtle exists only in secure contexts; on a plain
  // http or file:// page it is undefined and must not block
  // loading the ROM (the CRC32 still identifies it).
  if (!globalThis.crypto?.subtle) return "";
  const digest = await crypto.subtle.digest(
    "SHA-1",
    bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer,
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface RomInfo {
  size: number;
  crc32: string;
  sha1: string;
  /** True when the checksums match the known A03 system ROM. */
  knownA03: boolean;
  /** Human-readable verdict for the interface. */
  verdict: string;
}

/**
 * Validate a candidate system ROM. A wrong size is an error; a
 * checksum that differs from the known A03 values is only a warning,
 * because other legitimate revisions (A01, A04, PC-1500A) exist.
 */
export async function inspectRom(bytes: Uint8Array): Promise<RomInfo> {
  const crc = crc32(bytes);
  const sha1 = await sha1Hex(bytes);
  const knownA03 = crc === KNOWN_ROM_CRC32 &&
    (sha1 === "" || sha1 === KNOWN_ROM_SHA1);
  let verdict: string;
  if (bytes.length !== ROM_SIZE) {
    verdict =
      `Wrong size: ${bytes.length} bytes, expected ${ROM_SIZE}. ` +
      `This does not look like a PC-1500 system ROM.`;
  } else if (knownA03) {
    verdict = "ROM recognised: PC-1500 system revision A03, checksums correct.";
  } else {
    verdict =
      "Warning: right size but checksums differ from the known A03. " +
      "It may be another legitimate revision (A01, A04, PC-1500A) " +
      "or a damaged dump: loading it anyway, at your own risk.";
  }
  return { size: bytes.length, crc32: crc, sha1, knownA03, verdict };
}
