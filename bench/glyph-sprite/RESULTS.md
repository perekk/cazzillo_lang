# Risultati prototipo sprite a glifi

Harness: CIA/VICE warp PAL, 100 iterazioni per misura,
loop incluso, stessa astronave ASCII, taglie A 12x6
celle (24x12 quadranti) e B 8x8 celle (16x16),
quattro parità. Colonne: `bit-pure` = walk generico
attuale piano bit+colore chiamato direttamente
(`gfx-lores-blit-generic`/`grab-generic`, forma Dario
pre-Elena, non riscritto in forma Byte curata,
dichiarato); `glyph` = glifi in Cazzillo puro
(`glyph_sprite.cazz`); `glyph-naked` = stesso formato
con nucleo naked dichiarato (`glyph_naked.cazz`, loop
interni specializzati per parità/modo, bordi generici);
`elena` = blit/grab pubblico attuale con nucleo naked,
riferimento separato. Cicli/chiamata:

| taglia | parità x/y | celle | bit-pure set | glyph set | glyph-naked set | elena set | bit-pure OR | glyph OR | glyph-naked OR | elena OR | bit-pure grab | glyph grab | glyph-naked grab | elena grab | bit-pure restore | glyph restore | glyph-naked restore |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| A | 0/0 | 72 | 71751 | 27875 | 5972 | 7385 | 66924 | 22110 | 6058 | 7523 | 56108 | 15943 | 4095 | 7981 | 71752 | 15919 | 3941 |
| A | 1/0 | 78 | 78226 | 45085 | 8457 | 12184 | 72791 | 36853 | 8437 | 12232 | 61669 | 17150 | 4338 | 13837 | 78224 | 17115 | 4176 |
| A | 0/1 | 84 | 80735 | 50457 | 11015 | 9145 | 74211 | 40436 | 10238 | 8657 | 63080 | 18526 | 4707 | 9211 | 80733 | 18495 | 4528 |
| A | 1/1 | 91 | 88216 | 78509 | 17512 | 15315 | 80954 | 67303 | 16686 | 14879 | 69486 | 19925 | 4990 | 15825 | 88218 | 19892 | 4797 |
| B | 0/0 | 64 | 65647 | 25527 | 6576 | 7523 | 61459 | 20591 | 6555 | 7788 | 52141 | 14634 | 4009 | 7949 | 65647 | 14641 | 3880 |
| B | 1/0 | 72 | 73607 | 41793 | 8928 | 13702 | 69378 | 35605 | 9053 | 14067 | 58867 | 16243 | 4342 | 15759 | 73608 | 16232 | 4186 |
| B | 0/1 | 72 | 71818 | 44623 | 10410 | 8883 | 66991 | 37386 | 10001 | 8822 | 56991 | 16411 | 4460 | 8935 | 71819 | 16419 | 4307 |
| B | 1/1 | 81 | 80714 | 70464 | 16225 | 16399 | 74743 | 61354 | 15665 | 16390 | 64479 | 18223 | 4828 | 17474 | 80717 | 18211 | 4655 |

Oracle: schermo 1000/1000, colore 1000/1000
(`check_glyph.ts`): stamp glifi OR diagonale e set
pari, blit piano bit stessa astronave/parità con
risultato identico, shift x e y naked, grab/ripristino
puro e naked esatti dopo scribble, stamp naked
clippato a destra/basso, sentinel colore nelle celle
trasparenti OR.

Byte programma (programmi minimi `size_*.cazz`, DCE
attiva, contenuti dichiarati nei file): bit-pure
6.595 B, glyph-pure 6.932 B, glyph-naked 2.655 B,
elena 4.993 B. Attenzione: i programmi di taglia non
tirano le stesse parti di libreria (il naked glifi non
tira il walk generico né il blit pubblico), quindi sono
byte di programma completo per quel meccanismo, non
costo incrementale isolato. Tabelle glifi pure:
8 tabelle maschera da 16 = 128 B più quad/rev già in
libreria. Tabelle naked: quad 16, mezze fusioni 128,
cover-inverse 16, offset riga 50, rev 256 = 466 B.

## Lettura

In Cazzillo puro il meccanismo glifi vince sul piano
bit ovunque, ma con margini molto diversi per
operazione. Grab e ripristino sono copie di celle:
~220 cicli/cella contro ~750-1.026, circa 3,5x.
Stamp allineato: 307-399 cicli/cella contro 929-1.026,
circa 2,6-3x. Shift su un asse: 472-620 contro
883-1.022, circa 1,6-1,9x. Diagonale: 740-870 contro
890-997, solo 1,1-1,2x, perché in puro ogni cella paga
quattro accessi array con indice Number, quattro
lookup tabella, peek/poke schermo e colore con
indirizzo Number e i rami di bordo: il codegen Byte/
peek-poke che Hilde sta attaccando domina, non il
meccanismo. La prima forma generica con dispatch di
parità per cella misurava 514-1.006 cicli/cella ed era
più lenta del piano bit in diagonale; la forma
specializzata per parità è quella in tabella.

Il nucleo naked glifi porta stamp a 83-200
cicli/cella alle taglie demo e grab/ripristino a
53-63, battendo Elena su grab/ripristino di circa 3x
e sullo stamp allineato e shift x, perdendo sullo
shift y e in diagonale (A diagonale OR 16.686 contro
14.879) dove i bordi generici e il setup pesano.
Il bersaglio 25-35 cicli/cella non è raggiunto alle
taglie demo: il loop interno specializzato è in quel
territorio, ma bordi generici, setup e staging della
parola pubblica dominano su rettangoli da 64-91 celle.

Stima update demo (due astronavi A in diagonale
ripristino+grab+stamp OR, navicella stimata metà
della B pari): bit-pure ~567k cicli (~29 frame PAL),
glyph-pure ~239k (~12 frame), glyph-naked ~60k
(~3,1 frame), Elena ~104k (~5,3 frame). Nessuna
colonna rientra in un frame da 19.656 cicli; il
meccanismo glifi con nucleo naked è il più vicino e
il divario residuo è bordi/setup, non il loop interno.

## Leggibilità

Implementazione pura glifi: 324 righe totali in
`glyph_sprite.cazz` inclusi commenti, tabelle e i due
builder ASCII; il solo stamp specializzato è circa
145 righe con quattro loop quasi identici e 212
parentesi quadre nel file. Il walk piano bit attuale
è 198 righe (blit+grab generici) con 135 parentesi.
Il puro glifi è più leggibile per operazione (copia di
celle, fusione di metà via tabella) ma la
specializzazione per parità quadruplica il loop: è la
questione di design da segnalare, una macro che
generi il loop da espressione di maschera la
risolverebbe restando in linguaggio. Il nucleo naked
è 839 righe di asm in stringhe: potente, non
leggibile come il puro.

## Design: accanto o al posto

Pro formato glifi: grab/ripristino copie esatte e
veloci in ogni colonna; stamp shiftato senza
estrazione bit; formato nativo della pagina testo;
definizione ASCII naturale (builder candidato
`build-glyph-sprite`, parola generica da decidere).
Contro: colore della cella toccata dalla cella
sorgente principale, mentre il piano bit sceglie il
colore per parità in costruzione; dimensioni in celle
con sprite sempre pari in quadranti, il piano bit
accetta w/h arbitrari; clipping sinistro/alto non
nel prototipo (coordinate Byte); in puro la diagonale
guadagna poco finché il codegen peek/poke Byte non
migliora. Raccomandazione del prototipo: formato
glifi accanto al piano bit come formato sprite
lores, non sostituzione silenziosa; decisione a
Perekk coi numeri sopra.
