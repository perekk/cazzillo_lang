# Core/std audit (Nadia, base Laura e724edb)

Audit misurato, nessuna modifica compilatore/librerie. Bench riproducibili:
`run.ts` (primitive, 34 slot) e `run_loop.ts` (pattern loop, 14 slot),
CIA2/VICE warp PAL, 100x250 iterazioni, due corse, drift <0.1%.
Cicli netti = grossi - loop vuoto Byte (21.6). Nota: i netti sono
quantizzati a passi ~5.4 dall'unroller/X-index del loop di misura;
leggere come ±3.

## Frequenze corpus (256 file .cazz examples+lib+bench, regex su
## sorgente senza commenti; limiti: stringhe asm in lib contano,
## macro espanse non contate, frequenza statica non dinamica)

+ 3362, assign 3184, !< 2679, print 1693, prin 1357, - 1335,
< 995, > 912, poke 859, at 832, if 830, = 800, inc 740,
while 723, band 615, * 553, !n 530, either 519, change 452,
peek 437, shr 300, campo struct 296, and 272, shl 259,
bor 207, loop 162, # lunghezza 140, dec 125, foreach 107,
bxor 94, return 46, div/mod parola ~36 (infix / % a parte:
*40 32 occorrenze, /10 24, %10 23, *8 19).

## Primitive singole: cicli netti forma naturale dichiarata

Già a mano / buone: Byte+Byte 10.7, Byte+lit 10.7, Byte<lit if 12.0,
at Byte 11.2, change Byte 10.7, poke/peek base+i Byte 10.7 (leva
Hilde), call 1 param Byte inlinata 10.7, shr lit/var 10.7,
Number+Byte 14.6, at masked idx 15.0, and-if 19.3,
Number+Number 19.3 (mano ~11-13, gap piccolo), either assign 23.4,
foreach Byte sum 25.8/elem (while at+add 23.0: foreach non vince
qui, cursor+accumulo; mano ~15).

Pattern Hilde (genericità che tipo/contesto smentisce):
1. **Mul per costante**: Byte*10 114.8, Number*40 / i*40 136.2,
   Number*Number 262.9. Costante nota non strength-reduced
   (40 = shl5+shl3 ~20 cicli; 10 = shl3+shl1). * 553 occorrenze,
   *40 32 (es. examples/amiga/183:22 poke screen+y*40+x).
   Leva chiara: mul-const -> shift/add quando popcount basso,
   wrap mod 2^w identico, fallback MUL16. Rischio golden medio
   (molti siti), semantica nulla.
2. **Div/mod per costante**: /10 897.5, %10 910.4 (DIV16 generica).
   Reciproco moltiplicativo o routine specializzata /10,/100
   (print numeri!). /10 24, %10 23 occorrenze + NUM2STR interno.
   Leva da prototipare: correttezza su tutto il range da provare
   esaustiva 16-bit (65536 casi, fattibile in probe).
3. **Campo struct rw 127.7**: `accN: ent->pos; ent->pos: accN+1`
   paga indirizzo record+offset ricalcolato/classic. Mano ~25.
   Campo 296 occorrenze. Leva: base struct in zp + offset noto
   LDY #off/(zp),Y come Hilde; aliasing/reassign da provare.
   Da prototipare, guadagno alto per occorrenza.
4. **String length `s #` 55.8**: strlen runtime anche con literal
   noto ("hello cazzillo"); array # ha già known-length. Leva
   chiara: lunghezza nota da assegnazioni literal, come
   zpKnownLengthOf array; reassign non-literal invalida.
5. **Call 2 param Number 56.9** contro 1 param Byte 10.7 inlinata:
   inlining non scatta (corpo a+b). Chiamate ovunque. Leva:
   allargare euristica inline piccoli corpi 2 param zp; rischio
   byte crescita, misurare soglia.
6. **at Number array 32.6** (Byte 11.2): indice*2+base 16-bit.
   Leva: cursor/seq-pointer già esiste per loop sequenziali;
   accesso random Number resta. Medio.
7. **Number shl3 42.9, band 0xfff8 49.3** (con +1000 nel corpo,
   netto reale ~30): shift 16-bit letterale non srotolato in
   ASL/ROL x3 in posto. Leva chiara piccola.
8. **Confronto Number<512**: forma i+400<512 49.1 (include add);
   Laura dichiara ~10 ridondanti byte basso. Leva già candidata:
   confronto vs costante multiplo di 256 = byte alto. Chiara.

## Pattern loop classici (netti/elem, stesso harness)

fill poke base+i 10.7, fill change 10.7, copy array 16.1,
scan sum at 22.5, map in place 20.4, two arrays 21.5,
search at=7 18.2: **già intercettati** (Hilde indexed, seq-pointer,
unroller/X). seq poke addr/inc addr 19.3: poke-induction scatta
parzialmente, mano ~12.

Non intercettati:
1. **Induzione derivata addr=base+i*costante**: poke base+i*40
   167.3/elem! Mul generica ogni giro + indirizzo. Euristica:
   strength reduction induzione (addr += 40) o mul-const (leva 1
   sopra la porta a ~35). Frequenza: *40 32, row*320 lib
   c64-graphics:1603, nested row/col poke 216.7. **Top euristica.**
2. **Invariante ricalcolato**: accN: wN*40+i 44.0/elem, LICM non
   hoista mul (effetto collaterale? costo). Euristica LICM
   espressioni pure costose. Esempi LICM 105/106 esistono.
3. **Strided at i*2 57.9**: indice derivato mul Byte generica;
   seq-pointer strided esiste (145) ma forma at i*2 no.
   Euristica: cursor con passo costante.
4. **Reduce Number array 52.6** contro Byte 22.5: at Number +
   accumulo 16-bit; cursor Number con (zp),Y coppia.
5. **Nested row/col**: 216.7, somma di 1+2; indirizzo riga
   hoistato fuori dal loop interno è il pattern classico
   (graphics lib lo fa a mano con addr incrementale).

## Classifica leve primitive (rendimento/rischio)
1. Mul per costante shift/add — chiara, freq alta, rischio basso.
2. Confronto vs multiplo 256 byte alto — chiara, piccola.
3. String # lunghezza nota — chiara, piccola.
4. Shift/band 16-bit letterali in posto — chiara, piccola.
5. Div/mod per costante — prototipare, guadagno enorme/occ.
6. Campo struct zp+offset — prototipare, 127->~25.
7. Inline 2-param piccoli — prototipare, byte da misurare.

## Classifica euristiche loop (separata)
1. Induzione derivata base+i*k -> addr+=k (o mul-const) — top.
2. LICM espressioni pure costose (mul/div/invarianti indirizzo).
3. Cursor strided per at i*k.
4. Reduce/cursor Number array coppia (zp),Y.
5. Hoist indirizzo riga in loop annidati (conseguenza 1+2).

Già ottimizzati dichiarati: fill/copy/scan/map/search Byte,
peek/poke indicizzati, aritmetica Byte, confronti Byte,
call 1-param inline, foreach cursor (pari al while, non sopra).

## Paolo: mul-costante Horner + induzione derivata

Root cause mul: la catena shift/add esisteva già, ma ingenua
(zero + add per termine + shift progressivi della copia,
stima 98-118 cicli). Ora Horner dal digit più significativo
(acc = operando, shift + add/sub operando), byte basso in A;
se serve solo il byte basso catena 8-bit intera. Stessi slot:
Byte*10 114.8 -> 36.5 netti, Number*40/i*40 136.2 -> 99.8,
nested row/col 216.7 -> 179.1. Nadia stimava ~20 per *40:
ottimistico, 16 bit veri pagano 5 shift ROL + add + load/store.

Induzione derivata stretta dichiarata: while i<limit Byte,
corpo [poke base+i*k valore-letterale, inc i | i:i+1], base/k/
limit letterali, range sopra zp senza wrap 16-bit, puntatore
ZPC += k, entry base+i*k calcolato una volta (i iniziale
esatto). Derived poke base+i*40 167.3 -> 20.4 netti/elem.
Fuori forma (peek, valore variabile, base variabile, corpo
più lungo, aliasing zp) resta percorso generale con Horner.

Programmi: 207 23.916 -> 23.874 B, 213 5.430 invariato,
214 8.623, plasma 3.317 invariato, CRC16 1.235 invariato.
Probe tests/mul_const_probe.ts 25/25 VICE (wrap *320/*65535,
byte-only, derived entry i=3, mai entrato, step 7).
Oracolo grafica verde. Golden jobs=2: 116 diff su 646, totali invariati
503 ok/50 error, nessuna transizione; include diff stale
preesistenti (72 a base Elena), non rigenerato.

## Quinto: tre leve piccole chiare

1. Confronto unsigned contro multiplo di 256: < e >=
   decisi dal solo byte alto, <=/>/= byte basso solo a
   parita' di byte alto; branch e bool. Signed resta sul
   percorso generale (dichiarato). Bench Number<512
   49.1 -> 38.4 netti. Diagonale Laura stessa harness:
   diag 37781 -> 36043, shallow 27930 -> 25452, steep
   21317 -> 19310, scena fnv1a 28008c0c identica,
   bench prg 16214 -> 15998 B.
2. Lunghezza nota: s # con lunghezza provata (literal,
   assegnazioni tutte stessa lunghezza literal, array
   dimensionato con conteggio literal aggiunto alla
   prova) diventa load letterale invece di caricare la
   coppia indirizzo+lunghezza. Alias/parametro/riassegnazione
   diversa restano runtime. Bench string length
   55.8 -> 23.6 netti (resta la copia di assegnazione).
3. Shift/band letterali destinazione diretta: assegnazione
   Number da shl/shr letterale di scalare (cast Byte
   incluso) e da band/bor/bxor con maschera letterale
   atterra nello slot target senza round trip R0;
   self-shift letterale >=3 (byte >=2) in accumulatore.
   Bench Number shl3 42.9 -> 30.0, band fff8 49.3 -> 46.1
   (domina l'add interno). Espressione gia' in posto prima:
   il residuo era la copia R0->slot.

Programmi: 207 23874 -> 23643 B, 213 5430 invariato,
214 8623 -> 8641 B (+18 dichiarati, siti confronto/band
piu' grandi in byte ma meno cicli), plasma 3317
invariato, CRC16 1235 -> 1219 B. Probe
tests/small_levers_probe.ts 46/46 VICE (bordi 511/512/513,
767/768/769, signed e non-multiplo controlli, lunghezza
alias/parametro/riassegnazione, shift count>=16 e shr
signed). Oracoli grafica e lores verdi. deno check pulito.
Golden jobs=2: 150 differenze (Paolo 116, +34 asm piu corte/diverse), inclusi timeout di compilazione 207/210 sotto carico e voci nuove preesistenti; nessuna rigenerazione.
