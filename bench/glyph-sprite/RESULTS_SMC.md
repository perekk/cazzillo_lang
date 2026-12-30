# Sprite glifi pre-shiftati + SMC (Marco)

Decisioni Perekk 2026-12-30: SMC dietro flag per gli
sprite; ottimizzare il glifo prevenendo i problemi:
4 varianti pre-shiftate alla definizione spr; nessuna
misura pari imposta: definizione e grab in quadranti
arbitrari, padding trasparente interno.

## Formato

Sprite: header 4 byte `[w h cw ch]` (w/h quadranti
utente, cw=ceil(w/2), ch=ceil(h/2)), poi varianti
0/0, 1/0, 0/1, 1/1, ognuna maschere dw*dh + colori
dw*dh, dw=floor((ox+w-1)/2)+1, dh=floor((oy+h-1)/2)+1
(celle toccate vere). Colore variante scelto in
costruzione, regola sorgente principale come shift
al volo: risultato visivo identico, bordo per parita'.
Memoria: A 24x12 = 4+144+156+168+182 = 654 B;
B 16x16 = 582 B; dispari 15x11 = 388 B (4 varianti
8x6). Base non shiftata A: 144 B.
Grab sfondo: `grab-cells-q arr x y w h` quadranti
arbitrari, header `[cx cy dw dh]` celle toccate +
codici schermo + colori; `restore-cells-q arr`
esatto. Grab sprite da riusare: grab in variante
0/0 (maschere) + `glyph-expand-variants`.
Builder candidato: `build-glyph-sprite4 arr shape
colors w h` (righe ASCII w x h anche dispari +
cw*ch cifre colore). Costo una tantum misurato:
A 434.870 cicli, B 355.135 (~22/18 frame, al load).

## SMC

`lib/c64-lores-smc.cazz`, header requires selfmod,
include senza `--allow-selfmod` = errore compilazione
(verificato). Parole `-smc` come hires: `stamp-glyphs-smc
arr x y`, `grab-cells-smc`, `stamp-cells-smc`,
`grab-cells-q-smc`, `restore-cells-q-smc`,
`glyph-smc-prebuild arr` (slot al load, niente hitch).
Loop generato a runtime specializzato geometria dw/dh,
parita' + cover bordo destro/basso (misure dispari),
modo set/OR; colonne srotolate, righe loop, copia
allineata: nessuna fusione meta' vicine nel caldo.
Cache partizionata: 16 slot stamp 640 B + 16 slot
grab/restore 256 B, buffer heap 14.336 B, chiave
op/modo/parita'/dw/dh, hash tarato A/B. Prebuild A+B:
32 build, bench altri 4 rebuild (collisioni residue).
Dominio stamp dw<=13 dh<=16 tutto schermo set/OR;
grab/restore dw<=40; fuori dominio fallback puro
allineato/indicizzato, clip destra/basso. zp $02-$0d,
non rientrante. DCE: include senza uso = 230 B prg.
Byte programma size probe: puro pre-shift 7.835 B,
SMC 12.705 B (emettitore+fallback+builder; buffer
heap fuori prg).

## Misure (CIA/VICE warp PAL, stesse scene Katia)

Cicli/chiamata; puro pre-shift 20 iter, SMC 100.

| taglia | parita' | celle | puro set | puro OR | smc set | smc OR | smc grab | smc restore |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| A 12x6c | 0/0 | 72 | 45258 | 37428 | 8737 | 6613 | 3717 | 3718 |
| A | 1/0 | 78 | 50427 | 41753 | 10155 | 6935 | 3874 | 3879 |
| A | 0/1 | 84 | 53080 | 42899 | 9910 | 7134 | 4133 | 4143 |
| A | 1/1 | 91 | 59369 | 47948 | 10552 | 7470 | 4313 | 4581 |
| B 8x8c | 0/0 | 64 | 38529 | 31773 | 8357 | 6473 | 3852 | 3659 |
| B | 1/0 | 72 | 45011 | 37949 | 9022 | 7183 | 3877 | 3877 |
| B | 0/1 | 72 | 43750 | 35982 | 9229 | 7627 | 3962 | 3965 |
| B | 1/1 | 81 | 50871 | 41439 | 10005 | 7547 | 4206 | 4219 |

SMC per cella: OR 82-114, set 116-131 (colonne via
subroutine cover, slot 640), grab/restore 47-65.
Confronto A diagonale: shift al volo puro indicizzato
set 63.857 / OR 54.070 / grab 17.028; glifo naked
set 17.512 / OR 16.686 / grab 4.990; pre-shift SMC
set 10.552 / OR 7.470 / grab 4.313. Il pre-shift
rende lo stamp SMC quasi copia pura: il residuo e'
wrapper Cazzillo (ensure/pointer staging) + merge OR
schermo, non piu' fusione diagonale.

Stima demo (metodo Ilaria: 2 navicelle A diagonale
restore+grab+OR + giocatore meta' B pari):
**39.719 cicli = 2,02 frame PAL**. Bersaglio 1 frame
NON raggiunto, residuo onesto: wrapper per chiamata
e merge OR; contro puro indicizzato ~10 frame,
glifo naked ~3,1, Elena piano bit ~5,3. Prossime
leve: staging wrapper naked/inline, piano quad-char
nella variante per OR su sfondo vuoto, slot set
inline con buffer piu' grande.

## Verifica

`check_glyph_smc.ts`: oracle schermo 1000/1000,
colore 1000/1000; scene: OR/set 4 parita' vs shift
al volo identico, sprite dispari 15x11 4 parita' OR
+ set, grab/restore celle scribble esatto, grab-q
15x11 a origine dispari scribble/restore esatto,
clip destra/basso fallback OR+set, sentinelle
trasparenza OR nel pattern. `tests/check_lores.ts`
verde. Test mirati dichiarati, niente gate.

Bug radice trovati e fissati: TAX merge clobberava
contatore righe X (contatore su stack); skip OR
saltava INY; precedenze change/at/peek/poke con
indici composti e chiamata mask (cover bordo puro);
set dw13 sforava slot 640 corrompendo slot vicino
(colonne set via subroutine cover).
