# Sprite glifi SMC: leva wrapper (Sergio)

Decisione Perekk 2026-12-30: prima leva wrapper
verso un frame, poi demo. Base Marco ad8eb0f.

## Leve applicate, misurate una per una

Bench rapido SMC A/B 4 parita' + sequenza demo
(starfield, 2 navi A diagonale restore/grab/OR
raggruppate + giocatore B pieno), CIA/VICE warp.

1. Ensure fast-path ultima geometria + staging
   inline: demo stimata 39.683 -> 36.245 cicli,
   OR A diagonale 7.448 -> 6.971, grab 4.314 ->
   3.871, restore 4.582 -> 4.133 (~450/chiamata).
2. Shift invece di moltiplicazioni staging
   (riga schermo cy*40, offset slot): 36.245 ->
   35.797. Tabelle Number rom-array impossibili:
   rom-array solo Byte, dichiarato.
3. Y continuo nel loop generato (celle <= 255):
   avanzano solo puntatori schermo/colore di
   40-dw a riga. 35.797 -> 34.448 stimata,
   sequenza demo 50.647 -> 47.115.
4. Cache ultimo piano stamp (sprite/parita'/modo,
   generazione builds contro rebuild slot) +
   ensure restituisce indirizzo buffer: OR A
   diagonale 6.732 -> 5.128 nel bench ripetuto,
   demo stimata 34.588 -> 30.379. Raggruppare
   le chiamate per operazione fa colpire la cache;
   parita' che flippa o sprite alternati pagano
   il wrapper pieno sulla prima chiamata.
5. Ensure miss noinline (fast-path inline):
   programma probe 30.629 -> 23.902 B, heap
   sotto $A000. Inline dell'ensure intero
   gonfiava ogni sito di chiamata.

## Misurate e scartate

- Piano quad-char nella variante (+325 B sprite
  A, formato 3 piani): OR schermo vuoto non paga
  nella sequenza demo reale (47.115 -> 48.209,
  poi 50.714 con fast-path maschera piena e slot
  768), slot OR trabocca 640 B, buffer heap
  oltre $A000 nei programmi grandi. Rimosso.
  Set diretto quad era forte isolato (A pari
  5.151) ma il set non e' nel demo.
- Cache associativa 16 slot ricerca Cazzillo:
  bench senza rebuild (33 build) ma sequenza
  demo 47.133 -> 59.291, ricerca a ogni
  alternanza troppo cara. Rimosso.
- Cache piano 2 vie x 4 parita' su array:
  lookup array ~3.000 cicli/chiamata, OR A
  diagonale 8.207. Rimosso.
- Cache buffer grab/restore per geometria:
  sequenza demo 46.021 -> 46.775. Rimosso.
- Slot 12+12 buffer 10.752 B: rebuild da
  prebuild A+B (16 geometrie stamp) inquinano
  bench e demo. Tenuti 16+16, limite heap
  dichiarato da Marco resta.

## Numeri finali (probe Marco, stesse scene)

Cicli/chiamata SMC, prima Marco -> dopo Sergio:

| taglia | parita' | celle | set | OR | grab | restore |
|---|---|---:|---:|---:|---:|---:|
| A | 0/0 | 72 | 8737->7000 | 6613->4717 | 3717->2985 | 3718->3044 |
| A | 1/0 | 78 | 10155->8282 | 6935->4955 | 3874->3139 | 3879->3206 |
| A | 0/1 | 84 | 9910->7864 | 7134->4899 | 4133->3385 | 4143->3436 |
| A | 1/1 | 91 | 10552->8415 | 7470->5136 | 4313->3565 | 4581->3851 |
| B | 0/0 | 64 | 8357->6635 | 6473->4569 | 3852->3045 | 3659->2922 |
| B | 1/0 | 72 | 9022->7126 | 7183->5126 | 3877->3105 | 3877->3127 |
| B | 0/1 | 72 | 9229->7174 | 7627->5366 | 3962->3158 | 3965->3203 |
| B | 1/1 | 81 | 10005->7778 | 7547->5125 | 4206->3412 | 4219->3443 |

Demo stimata (metodo Ilaria): **~30.400 cicli =
1,55 frame PAL** (30.372 e 30.717 in due run,
rumore di layout), da 39.719 = 2,02. Bersaglio
1 frame NON raggiunto. Sequenza demo misurata
(giocatore B pieno, wrapper q): 46.021 cicli =
2,34 frame, da 50.647 prima delle leve in
questa sequenza.

Pavimento onesto: copia grab/restore 91 celle
~2.433 cicli interni (24/cella + righe), OR
~3.600 interni; wrapper residuo ~900-1.500 a
chiamata (staging zp, indirizzo schermo, cache
compare). Due navi A + giocatore mezzo B anche
a wrapper zero restano ~17-18k interni, vicino
al frame: un frame pieno richiede anche leve
sul loop generato o demo ridotta/alternata,
non solo wrapper. Prossime candidate: staging
naked con piano in zp riservata, fusione
restore+grab su rettangoli sovrapposti,
aggiornamento a frame alterni per nave.

Byte: size probe SMC 12.705 -> 14.609 B
(+1.904: plan cache, ensure slow, staging
inline; buffer heap invariato 14.336 B).
Pre-shift puro 7.835 B invariato.

## Verifica

check_glyph_smc: oracle schermo 1000/1000,
colore 1000/1000, builds prebuild A+B 32,
bench 36 come Marco. check_lores verde.
DCE include senza uso e errore senza
--allow-selfmod verificati a chiusura.
Test mirati dichiarati, niente gate.
