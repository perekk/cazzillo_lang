# Sprite lores a glifi, shift al volo (prototipo)

> Promozione 2026-12-30 (decisione Perekk): le parole
> indicizzate e pre-shiftate misurate qui vivono ora in
> `lib/c64-lores-glyph.cazz`; `glyph_indexed.cazz` e
> `glyph_preshift.cazz` non esistono più in bench e le
> probe li includono dalla libreria. Questo README e i
> RESULTS restano la storia della misura.

Idea di Perekk, 2026-12-29: invece di sprite pre-shiftati,
calcolare gli shift al volo, "un loop su N caratteri e
scegliere un altro carattere al posto dell'attuale".
Prototipo misurato per decidere il design coi numeri:
il formato glifi NON è deciso, le parole sono candidate.

Confronto principale a parità di linguaggio, Cazzillo
puro da entrambe le parti, stessa astronave, stesse
taglie (12x6 celle = 24x12 quadranti, 8x8 celle =
16x16), quattro parità, stamp set, stamp OR
trasparente, grab, ripristino, stesso harness CIA/VICE
warp, 100 iterazioni. Colonna di riferimento separata:
il blit/grab pubblico attuale con nucleo naked di Elena.

## File

- `glyph_sprite.cazz` — implementazione candidata pura:
  formato maschere quadrante+colore per cella, `stamp-glyphs`
  (set/OR via `blit-mode`, shift x/y/diagonale via
  tabelle maschera da 16), `grab-cells`/`stamp-cells`
  copie esatte del rettangolo toccato, builder ASCII
  `build-glyph-sprite` e builder piano bit
  `build-bit-sprite` dalla stessa definizione leggibile.
- `probe.cazz` — bench (88 misure) più scena oracle.
- `check_glyph.ts` — compila, esegue in VICE warp,
  oracle schermo+colore indipendente, tabella cicli,
  byte dei programmi di taglia.
- `glyph_naked.cazz` — nucleo naked dichiarato dello
  stesso formato, confronto separato.
- `size_bit_pure.cazz`, `size_glyph_pure.cazz`,
  `size_glyph_naked.cazz`, `size_elena.cazz` —
  programmi minimi per i byte.
- `RESULTS.md` — numeri e lettura.

La colonna "bit-pure" è il walk generico attuale
(`gfx-lores-blit-generic`/`gfx-lores-grab-generic`, la
forma Dario pre-Elena) chiamato direttamente, senza
riscriverlo in forma Byte più curata: dichiarato, il
confronto è meccanismo attuale così com'è in linguaggio
contro meccanismo glifi curato in linguaggio.

Semantica colore dichiarata: nel formato glifi il
colore di una cella toccata è quello della cella
sorgente principale (limitata alla griglia sprite),
perché una cella shiftata pesca quadranti da fino a
quattro celle sorgente e l'hardware tiene un colore
solo. Nel piano bit il piano colore è scelto per
parità da chi costruisce l'array; nel bench il builder
usa la stessa regola della cella principale, così i
due meccanismi devono dare schermo+colore identici
(oracle). Clipping glifi: destro/basso per
intersezione; coordinate Byte, niente clipping
sinistro/alto nel prototipo, gap dichiarato.
