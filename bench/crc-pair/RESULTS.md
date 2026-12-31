# CRC16 resident pair (Fabio, 2026-12-31)

Base `865543f` (Dario: countdown DEX accumulator-resident,
crc8 86 tick, crc16 146 tick invariato).

Leva: nel loop piccolo counted con idioma carry-shift e mix
morto, anche la forma Number diventa residente: byte basso
in accumulatore per tutto il loop, byte alto ROL nel suo slot
zp attraverso il carry di ASL, xor condizionale diretto sul
byte basso e via TAY/LDA/EOR/STA/TYA sul byte alto, countdown
DEX/BNE invece di INX/CPX/BCC. Un load e uno store del byte
basso per loop. Poli con byte alto o basso zero saltano la
meta' xor vuota.

Misure VICE warp PAL, esempi cbench, checksum a schermo:

- crc16: 146 -> 129 tick, checksum 65488, .prg 1213 -> 1220 B
  (setup countdown). Oscar64 128 tick.
- crc8: 85 tick, checksum 162 (Dario 86, granularita' tick).

Verifica: `tests/crc_pair_probe.ts` 7/7 oracle (poli
0x1021/0x8005/0x00FF/0xFF00, start j=3, zero trip, start
oltre limite, mix vivo letto dopo il loop), resident x6 in
asm; deno check; golden mirato `--only=cbench`: 2 diff asm
spiegati (crc8 countdown Dario, crc16 resident pair), zero
transizioni. Golden completo e gate skip dichiarati:
integrazione notturna in parallelo, refresh una volta sola.
