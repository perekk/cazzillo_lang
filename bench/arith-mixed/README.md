# Micro-benchmark aritmetica mista Number/Byte

Step codegen 2026-12-28. Timer CIA2 A+B 32 bit, VICE
warp PAL display acceso, due corse concordi. 10000
iterazioni, overhead loop e accumulatore inclusi in
ogni riga (loop vuoto 34.4 cicli/iter).

Run: `source ~/workspace/cazzillo-test-env/setup.sh`
poi `deno run --allow-all bench/arith-mixed/run.ts`.

## Base c33bc90 (cicli/iter)

| operazione | cicli |
|---|---:|
| loop vuoto | 34.4 |
| Number*Byte | 324.0 |
| Byte*Number | 363.7 |
| Number*Number piccoli | 297.0 |
| Number*Number grandi | 406.6 |
| Number+Byte | 71.9 |
| Number+Number | 77.3 |
| Number-Byte | 102.0 |
| row shl5+shl3 | 212.3 |
| Byte*40 | 185.6 |
| catena indirizzo rawplot | 323.9 |
| Number shl 5 | 122.3 |
| Number band fff8 | 77.3 |
| i*40 (indice loop) | 186.7 |
| Number*40 | 186.7 |

Stato già presente prima dello step, verificato in
asm: moltiplicazione generica con forma corta
byte-range scelta a compile time (zpExprProvablyByteRange)
o a runtime dal byte alto zero di un operando (idea
Perekk già implementata), terminazione anticipata sul
moltiplicatore; analisi intervalli whole-program
(zpIntervalOf: letterali, Byte, peek, band/mod/shr,
loop guardati, confronti) già consumata da mult,
confronti e indici; shift per costante srotolato
ASL/ROL in zp; addizione immediata piccola con
BCC/INC; slot-direct add chain con BCC/INC per Byte.

Gap misurati: Byte*Number paga lo swap dei registri
(+40 vs Number*Byte); catena indirizzo paga due shift
16-bit ASL/ROL separati e ricariche; Number-Byte non
ha la forma slot-direct di Number+Byte.

## Dopo leve (cicli/iter)

| operazione | prima | dopo |
|---|---:|---:|
| Number*Byte | 324.0 | 318.7 |
| Byte*Number | 363.7 | 318.7 |
| Number*Number piccoli | 297.0 | 290.8 |
| Number*Number grandi | 406.6 | 405.5 |
| Number+Byte | 71.9 | 71.9 |
| Byte+Number | 71.9 | 71.9 |
| Number+Number | 77.3 | 77.2 |
| Number-Byte | 102.0 | 97.5 |
| Byte-Number | 97.5 | 97.5 |
| row shl5+shl3 | 212.3 | 169.5 |
| Byte*40 | 185.6 | 182.4 |
| catena indirizzo | 323.9 | 251.1 |
| Number shl 5 | 122.3 | 112.6 |
| Number band fff8 | 77.3 | 77.3 |
| i*40 / Number*40 | 186.7 | 183.4 |

Respinta: fusione [x shl a]+[x shl b] -> x*costante
in optimize (Byte*40 182 > forma shift 169).
