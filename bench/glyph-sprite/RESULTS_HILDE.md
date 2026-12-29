# Rimisura glifi puri con leva Hilde (Katia)

Base: Ilaria 0610008 + Hilde 9e974d1 (cherry-pick).
Harness identico a RESULTS.md: CIA/VICE warp PAL,
100 iterazioni, taglie A 12x6 celle e B 8x8 celle,
quattro parità. Cicli/chiamata, colonne pure.

## Passo 1: stesso sorgente, compilatore con leva

La leva NON scatta sulle forme esistenti
(`poke addr`, `poke addr + 54272`, `peek addr`,
indici array Number): 0 occorrenze "byte-indexed"
in probe.asm, numeri identici a Ilaria entro poche
unità, byte programmi invariati (bit-pure 6.595,
glyph-pure 6.932, glyph-naked 2.655, elena 4.993).
Esempio A diagonale 91 celle: bit set 88.218,
glyph set 78.513, bit OR 80.956, glyph OR 67.297,
bit grab 69.486, glyph grab 19.931, bit restore
88.215, glyph restore 19.892. Oracle schermo/colore
1000/1000. Effetto leva a sorgente invariato: nullo,
come atteso: il sorgente non scrive base+offset Byte.

## Passo 2: variante indicizzata Byte dichiarata

`glyph_indexed.cazz`: stesse parole candidate con
suffisso -idx, base riga schermo/colore più offset
Byte (`poke addr + i !n`, `poke caddr + i !n`,
`peek addr + i !n`), indici array Byte (bi/ci/idx/
total), dominio dichiarato cw*ch<=255 celle.
330 righe / 215 parentesi contro 324 / 212
dell'originale: leggibilità invariata, tre righe
per le basi colore. La leva scatta: 27 siti
byte-indexed in probe_idx.asm. Byte programma
glyph indicizzato 5.610 contro 6.932 (-1.322).

| taglia | parità | celle | bit-pure set | glyph-idx set | bit-pure OR | glyph-idx OR | bit-pure grab | glyph-idx grab | bit-pure restore | glyph-idx restore |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| A | 0/0 | 72 | 63010 | 23354 | 58602 | 18373 | 52615 | 13618 | 63012 | 13615 |
| A | 1/0 | 78 | 68905 | 37067 | 63959 | 29939 | 57889 | 14667 | 68914 | 14665 |
| A | 0/1 | 84 | 70894 | 41173 | 64975 | 32431 | 59136 | 15801 | 70890 | 15810 |
| A | 1/1 | 91 | 77704 | 63857 | 71116 | 54070 | 65213 | 17028 | 77703 | 17026 |
| B | 0/0 | 64 | 57880 | 21202 | 54051 | 16968 | 48970 | 12349 | 57877 | 12349 |
| B | 1/0 | 72 | 65082 | 34251 | 61198 | 28935 | 55333 | 13748 | 65082 | 13751 |
| B | 0/1 | 72 | 63322 | 36177 | 58908 | 29908 | 53515 | 13835 | 63320 | 13841 |
| B | 1/1 | 81 | 71356 | 57123 | 65922 | 49215 | 60604 | 15409 | 71356 | 15415 |


Attenzione confondente dichiarato: anche la colonna
bit-pure migliora nel probe indicizzato (A diagonale
set 88.218 -> 77.704) pur a sorgente bit invariato:
è effetto di allocazione/layout del programma probe
diverso, non della leva sulle forme bit (0 siti
byte-indexed nel probe originale). Il confronto
pulito glifi è passo1 -> passo2: A diagonale set
78.513 -> 63.857 (-19%), OR 67.297 -> 54.070
(-20%), grab 19.931 -> 17.028 (-15%), restore
19.892 -> 17.026 (-14%); allineato A set
27.877 -> 23.354, OR 22.105 -> 18.373. Cicli/cella
glifi indicizzato: stamp allineato ~255-331,
shift un asse ~384-502, diagonale ~594-705,
grab/restore ~187-193.

Stima update demo (stesso metodo Ilaria): glifi
puri indicizzati ~197k cicli (~10,0 frame PAL da
19.656) contro ~239k pre-leva, Elena naked ~104k
(~5,3), glifi naked ~60k (~3,1). Il puro indicizzato
resta lontano da un frame alle taglie grandi: il
residuo diagonale è quattro accessi array + lookup
+ rami bordo per cella, non più peek/poke.

Oracle check_glyph_idx schermo/colore 1000/1000,
check_lores verde. Nessun naked nella variante.
