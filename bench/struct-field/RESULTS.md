# Struct field zp+offset (Dario, base Zeno bd9f739)

Metodo: `probe.cazz`, harness CIA2/VICE warp PAL come
loop-audit, 100x250 iterazioni, netti = grossi - loop
vuoto Byte (21.6). Baseline riproduce Jacopo esatto.

| forma | prima | dopo | delta |
|---|---:|---:|---:|
| read-number | 62.2 | 21.5 | -65% |
| read-byte | 41.8 | 10.7 | -74% |
| rw | 127.7 | 71.9 | -44% |
| inc-field | 101.9 | 59.0 | -42% |
| two-fields | 115.8 | 53.7 | -54% |
| arr-field | 114.8 | 89.1 | -22% |
| arr-two-fields | 239.3 | 222.2 | -7% |
| arr-alias | 216.7 | 144.9 | -33% |
| read-long | 96.5 | 42.9 | -56% |
| write-number | 69.7 | 54.7 | -22% |
| read-offset8 | 62.2 | 21.5 | -65% |

Meccanismo, generico:

- Lo slot di una variabile struct e' un puntatore record
  da 2 byte: shareable e zp-eligible come uno slot
  Number, candidato pool caldo con peso 8x perche' un
  puntatore record in zp trasforma ogni accesso campo in
  `LDY #offset / LDA (slot),Y`, senza load base ne' copia
  TOS. Alias, parametri e locali condividono le stesse
  prove di interferenza/escape degli scalari.
- Load campo scalar/pair/Long/2Long/struct attraverso
  slot zp o registro base zp diretto, byte alti prima e
  prima coppia via A/X quando destinazione e puntatore
  coincidono; offset oltre range indiretto resta fold TOS.
- Store campo diretto attraverso slot zp o registro base.
- Assegnazione da campo diretta nello slot destinazione
  (scalar/Long/pair/struct), niente round-trip R0.
- Operando destro campo diretto in plus/minus attraverso
  slot zp, cast widening Byte incluso, SByte escluso
  (sign-extension).

Seconda leva, crc: loop piccolo accumulator-resident
conta X a ritroso con DEX/BNE invece di INX/CPX/BCC,
indice morto nel corpo, slot finale = limite come prima.
Crc8 VICE 88 -> 86 tick, crc16 146 invariato, checksum
162/65488. Golden mirato cbench: solo crc8 asm
14970 -> 15023 B (setup countdown e commenti allocazione).
Golden mirato 206 entities: asm 18545 -> 17346 B.

Verifica: `tests/struct_field_zp_probe.ts` verde
(simulatore, zp fallback 0, aliasing, array, parametro,
pair/struct/Long, offset 260), quad zp verde, small
levers 46/46, run_tests struct 5/5, crc 2/2, deno check.
Golden completo e gate non girati: integrazione notturna
in parallelo, refresh golden una volta sola li'.

Leve nuove registrate:

- Slot pair/array caldo in zp come puntatore+lunghezza:
  stessa forma dello slot struct, beneficio da misurare.
- Operando campo diretto in band/bor/bxor e confronti
  (plus/minus fatti).
- CSE indirizzo elemento array tra due campi dello
  stesso accesso: arr-two-fields resta 222.2, il costo
  e' rivalutare `[mobs at i]` due volte.
- LICM campo struct invariante nel loop (audit 84.2).
- Countdown DEX generico per loop piccoli con indice
  morto, e crc16 resident pair: crc16 resta 146 tick.
