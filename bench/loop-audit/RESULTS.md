# Loop/expression audit (Jacopo, base Gabriele e94a28d locale non pushato)

Base: `e94a28d` (Gabriele sprite virtuali, locale) sopra `fef78f1`
(Fabio staging) sopra `e1c795a` (main pushato). Solo audit: nessuna
modifica a compilatore/librerie, nessun push.

Metodo: `probe.cazz` 67 slot + `probe2.cazz` 8 slot, harness CIA2/VICE
warp PAL come Nadia (`run.ts`/`run2.ts`, 100x250 iterazioni, due corse,
drift <0.1% salvo dove dichiarato). Netti = grossi - loop vuoto Byte
(21.6). Forme naturali contro equivalenti scritti a mano: il delta e'
il valore della leva. `wN`/`vN` inizializzati da `peek 0xd012` per
evitare propagazione di costanti note (prima corsa senza: call3/4/6 e
LICM sottostimati, rimisurati). Corpus: `corpus.py`, 248 file
examples+lib, regex senza commenti; limiti: stringhe asm contano,
macro espanse no, frequenza statica non dinamica.

## Bug inatteso trovato (segnalato in audit, fixato da Marco)

`bug-binder-reuse.cazz`: riusare lo stesso nome binder in
`loop 'k' 10 '[...]` e poi `foreach bytes 'k' 'v' [...]` genera asm
con label spazzatura `V_[change mobs k new Mob [...]]` e dasm fallisce
"Unknown Mnemonic". Riproduce anche in forma minima senza struct.
Nel probe rinominato il secondo binder. Causa radice (Marco): il body
quotato `'[ ... ]` non ha scope proprio, quindi il placeholder del
binder Syntax Word veniva registrato nel contesto caller e sopravviveva
alla capture; il binder literal del foreach lo teneva vivo come
variabile caller con token = testo del body. Fix: contesto di cattura
proprio per la forma quotata, identita' element del contesto enclosing
non piu' sovrascritta dai word_block, binder foreach contato come
dichiarazione e non come riferimento. Regressione permanente:
`tests/binder_reuse_probe.ts`.

## Confronto con Nadia / leve gia' fatte (residuo misurato)

- Hilde peek/poke indicizzati: confermato, poke/peek varbase+i 10.7.
- Paolo mul-costante Horner + induzione derivata: derived-poke
  base+i*40 20.4 anche con valore variabile e base variabile (forma
  piu' larga di quella dichiarata da Paolo). Residuo: derived-**peek**
  127.7, derived-change 54.7, strided-at i*2 57.9, i*40 125.5.
- Quinto confronti multiplo-256, lunghezza nota, shift/band in posto:
  in base, non rimisurati (gia' in RESULTS core-audit).
- Fabio staging: call6 con argomenti ignoti 240.3 netti, call4 144.4,
  call3 95.5, call2N 59.0, call2B 10.7 (inlinata). Lo staging Number
  costa ~30-45 cicli/argomento oltre il secondo: il fix Fabio ha
  chiuso la correttezza, il costo resta.
- LICM: invariante `wN*40+i` 50.0 = manuale 49.6, **gia' hoistato**.
  Residuo LICM: campo struct invariante 84.2, `nums at 7` invariante
  60.6 (contro ~33 atteso se hoistato), funzione pura invariante
  `f2 wN vN` 28.2 (non hoistata, ma e' una call vera ogni giro).

## Espressioni singole: netti misurati

Div/mod dominano tutto: /10 897.5, %10 910.4, coppia /10+%10 1804.6
(nessuna fusione divmod), /40 884.1, %40 897.1, /320 869.5,
Byte /10 843.5, Byte %10 846.7. /256 52.6 e %256 49.3: potenza di
due NON strength-reduced (a mano shr/band ~11-16). Corpus: div 147,
mod 167 occorrenze (lib 55/47, examples/c64 73/102), /10 8, %10 10
ma NUM2STR/print numeri li esegue in loop interno; %256+/256 16.
Outlining: corpi div inline in 207: 4 siti, 212: 12, 214: 7
(zp_div_loop), ognuno ~29 B di loop + setup; un helper condiviso
risparmia ~35-45 B/sito oltre il primo, al costo di JSR+staging.

Struct: lettura campo 62.2, rw 127.7, `ent->pos: ent->pos+1` 101.9,
due campi 115.9, `[mobs at i]->pos` 114.8, due campi da array 239.3,
alias manuale `'mob mobs at i` 216.8 (l'alias aiuta poco: il costo e'
nel campo, non nell'indice). Corpus `->` 448 occorrenze, in crescita
(entities 206 e' il pattern naturale utente). A mano zp+offset: ~25.

CSE: `[i*40]+[i*40]` 151.3, tmp manuale 129.8 (l'assegnazione tmp
costa; CSE vero in registro zp varrebbe ~75). 69 righe corpus con
sottoespressione `[...]` ripetuta identica sulla stessa riga.
Costanti: `i+[40*25]` = `i+1000` 44.0, folding gia' fatto.
Peek volatile x2 30.1: correttamente NON CSE-ato (due letture).
Funzione pura CSE `f2 wN vN + f2 wN vN` 28.6 = una call: gia' CSE
o inlining+fold, non e' un residuo.

Call: vedi sopra. call-nested 106.2. Inline 2-param Number resta il
buco Nadia (59.0 contro corpo a+b ~19): euristica inline piccoli
corpi 2-param zp non ancora allargata.

at/change Number 33.3, copy Number array 66.6, map Number 80.5,
two-array Number 97.2 (la LICM base array di 114 non copre due
array insieme), reduce Number 54.5 contro Byte 23.5.
mul-var 251.5, mul-320 122.3 (Horner 16-bit), expr-chain 149.1,
shl-var Number 33.3, cmp Number var 5.4 (gia' buono), either 35.2.

Either/and (probe2): either-and4 59.9 contro if-and4 49.8,
either-and2B 31.8 contro if-and2B 20.4, either-or 40.8. In piccolo
resta zp; in 207 le 4 either di gfx-line-pat/fill-rect/line-xy
cadono in classic (fallback report: branch-or-loop-fallback x4,
sito core.cazz:70) sotto pressione zp della funzione grande.

## Loop interi: netti/elem

Gia' buoni: fill/derived-poke 20.4, reduce Byte 23.5, search 19.2,
while-downto grossi 16.3 (test+dec fusi, piu' economico del vuoto
crescente 21.6), loop-macro acc 15.1, acc Number 19.3, acc Long 21.4.
Foreach sum 23.7 pari al while-at 22.7 (recuperato rispetto a Nadia),
ma con indice 68.7 e Number 49.1 restano indietro. Corpus foreach
109 contro while 747: foreach con indice e' la forma naturale da
recuperare (cursor+contatore zp).
Nested row/col naturale 179.1 contro addr incrementale manuale 83.8
(either per il salto riga inclusa; senza either sarebbe ~47):
l'induzione derivata non si compone in due dimensioni
(`base+[i shr 4]*40+[i band 15]`). E' il pattern plot/screen utente.
Strided/reduce: vedi sopra. Accumulatori zp persistenti: gia' in
posto per Byte/Number/Long scalari; residuo e' l'accumulatore
**campo struct** (101.9) e reduce Number (54.5).

## Candidati Ilaria verificati su base

- PUSH16/POP16 in 207: grep grezzo 86+34=120, ma 36 sono righe
  commentate dal peephole (`; JSR PUSH16`): **reali 68+16=84**.
  212: 28 reali, 214: 2, 206/213: 0. Tutti gli 84 di 207 stanno
  nelle 4 either classic sopra (condizioni and-chain SNumber in
  gfx-line-pat righe 1125-26/1163-64, gfx-line-xy 1210,
  gfx-fill-rect 1293): non staging, non Long. La leva e' tenere
  either-and in zp sotto pressione registri, o branch-fusion della
  condizione; in piccolo (probe2, min3) non riproduce.
- Ellipse/line-pat duplicazione: in 207 gfx-line-pat ~1622 istruzioni
  asm contro gfx-line-xy ~893, gfx-ellipse ~1694 (conteggio istruzioni
  tra entry di funzione). Dentro line-pat, le due either classic
  occupano ~1570 righe asm: gran parte della "duplicazione" e' il
  fallback, non la variante pattern. Condivisione core pattern/
  non-pattern resta scelta di libreria per Perekk, dopo il fallback.
- Outlining mod/div: vedi sopra, 4/12/7 siti inline in 207/212/214.

## Classifica leve espressione (frequenza x guadagno x rischio)

1. **Div/mod per costante** (reciproco o routine /10 specializzata,
   fusione divmod stessa coppia): ~900 -> ~60-120 stimati, freq
   media ma dinamica alta (print numeri, entities %26/%4).
   Semantica: wrap/div-zero da provare esaustivo 16-bit. Rischio
   golden medio. Non deve scattare: divisore variabile, signed
   senza prova separata.
2. **Campo struct zp+offset** (base in zp, LDY #off/(zp),Y, CSE
   indirizzo record tra campi dello stesso accesso): 62->~15 lettura,
   239->~40 due campi array. Freq 448 e crescente. Aliasing:
   reassign record, alias che scrive, call tra due letture devono
   invalidare. Rischio golden medio-alto (molti siti).
3. **Inline piccoli corpi 2-3 param Number** + staging economico:
   call2N 59->~20, call6 240. Rischio byte crescita, soglia da
   misurare. Non scattare: ricorsione, naked, address-taken (gia').
4. **Div/mod potenza di due** -> shr/band: 50->~13, freq 16+,
   rischio quasi zero, semantica ovvia unsigned. Piccola e chiara.
5. **CSE sottoespressioni pure costose** (mul/div/at, mai peek):
   ~75/sito mul40. Rischio: effetti/aliasing tra le due occorrenze.
6. Outlining div/mod/mul inline: byte, non cicli. 212/214 beneficiano.

## Classifica leve loop (separata)

1. **Induzione derivata generalizzata**: peek base+i*k (127.7->~25),
   change/strided at i*k (57.9->~25), nested row/col (179->~50).
   Estensione Paolo, stessa euristica AST, niente IR. Non scattare:
   wrap indirizzo, i modificato nel corpo, aliasing zp, peek
   volatile a indirizzo che cambia significato (MMIO strided: solo
   se base fuori MMIO o dichiarato).
2. **Either-and in zp sotto pressione** (fallback classic): 84 JSR
   PUSH/POP + ~1570 righe asm in 207, cicli condizione. Beneficiari
   207/212 (grafica). Rischio: allocazione zp, golden alto ma locale.
3. **Foreach con indice / cursor Number**: 68.7 e 49.1 -> pari while.
4. **LICM campo struct / at costante / pura invariante**: 84/61/28
   -> hoist. Sicurezza: call/poke nel corpo invalidano (come 114).
5. **Reduce/copy/map Number cursor coppia (zp),Y**: 54/67/81 -> ~35.
   Two-array Number 97: doppia base LICM.

## Raccomandazione primo passo

Div/mod per costante con prova esaustiva, partendo da potenza-di-due
(triviale) e /10-%10 con fusione divmod: guadagno per occorrenza un
ordine di grandezza sopra tutto il resto, semantica chiudibile con
prova 65536 casi, e sblocca print numeri/entities. In parallelo
dichiarato: il bug binder loop/foreach va indagato prima di qualunque
leva loop (regola bug inatteso).
