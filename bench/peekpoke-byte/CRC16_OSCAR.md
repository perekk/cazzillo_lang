# Effetto leva peek/poke Byte (Hilde 9e974d1) sui benchmark vs Oscar

Misurato 2026-12-30, Olivia. Confronto pulito: base Elena `5edd1ad`
(pre-leva) contro stessa base + cherry-pick Hilde `9e974d1`
(`7b8d412` in questo branch). Stessi sorgenti, stesso harness,
nessuna altra differenza. Oscar non rimisurato: numeri registrati
2026-12-22 (C-Bench, jiffy PAL, Oscar -O3 stesso harness) e
2026-12-29 (gfx_bench, CIA2).

## Risultato

| bench | .prg prima | .prg dopo | identico? | Oscar registrato |
|---|---:|---:|---|---|
| CRC8 (168) | 1224 | 1224 | byte-identico (md5) | 59 jiffy, noi 198 (3,36x) |
| CRC16 (169) | 1235 | 1235 | byte-identico (md5) | 128 jiffy, noi 405 (3,16x) |
| Sieve (170) | 1728 | 1728 | byte-identico (md5) | 631 jiffy, noi 921 (1,46x) |
| Sieve bit (171) | 1749 | 1749 | byte-identico (md5) | 1084 jiffy, noi 2907 (2,68x) |
| Plasma (68) | 3317 | 3317 | byte-identico (md5) | 43,3 ms/frame (2026-12-20) |
| gfx_bench | 12627 | 12395 | -232 byte | vedi bench/oscar-gfx/RESULTS.md |

Byte-identico significa cicli identici per costruzione, non
"entro il rumore": la leva non scatta in nessuno dei bench
C-Bench/plasma. Scatta nel gfx_bench (-232 byte; asm con
55 STA ,Y e 40 LDA ,Y, in parte preesistenti da altre
euristiche), coerente con Hilde: esempio 207 -441 byte,
breakout 214 -282 byte.

## Perché CRC16 non cambia

La forma calda è `peek 0xE000 + i` con `i` Number 0..8191:
l'indice non è Byte né provabilmente Byte, quindi la leva
Hilde (indice Byte = registro Y) non si applica. Inoltre il
loop era già servito dall'euristica scan-cursor preesistente:
asm `LDY #0 / LDA (ZPC0),Y` con cursore zp avanzato accanto
all'inc, nessun ricalcolo indirizzo per byte. Il costo CRC16
sta nel loop interno bitwise (mix/compare/shift per bit),
non nella lettura. Checksum verificato: harness
bench-cbench-crc16 ok, risultato 65488.

Lezione: la leva paga dove l'indice è naturalmente Byte
(grafica lores/hires, celle, righe), non dove l'indice è
Number su 8 KB o dove un cursore sequenziale già copre
l'accesso. La bestia nera CRC16 resta il loop per-bit
contro Oscar, leva diversa.
