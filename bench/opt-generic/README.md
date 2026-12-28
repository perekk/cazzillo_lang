# Micro-bench ottimizzazioni generiche

CIA2 32 bit, VICE warp PAL, due corse. Run:
`source ~/workspace/cazzillo-test-env/setup.sh`, poi
`deno run --allow-all bench/opt-generic/run.ts`.

Baseline 3d38e3e (cicli/iterazione, loop incluso):

| forma | cicli |
|---|---:|
| loop vuoto | 34.3 |
| CSE sottoalbero ripetuto | 180.3 |
| CSE chiamata pura ripetuta | 679.1 |
| LICM espressione invariante | 117.3 |
| LICM chiamata pura invariante | 366.3 |
| fill flags[i]=1 | 14.2 |
| mark stride prime | 34.7 |
| scan flags[i] | 30.8 |

## Dopo purezza+CSE+LICM

| forma | prima | dopo |
|---|---:|---:|
| CSE sottoalbero ripetuto in loop | 180.3 | 133.0 |
| CSE chiamata pura ripetuta in loop | 679.1 | 133.1 |
| LICM espressione invariante | 117.3 | 93.8 |
| LICM chiamata pura invariante | 366.3 | 93.8 |
| fill flags[i]=1 | 14.2 | 15.2 |
| mark stride prime | 34.7 | 34.7 |
| scan flags[i] | 30.8 | 30.8 |

Le righe CSE in loop sono anche invarianti, quindi LICM
le solleva una volta; CSE da sola, prima di LICM, era
171.7 sottoalbero e 420.5 chiamata pura. Fill resta
page-form (STA (ptr),Y / INY / BNE); +1.0 ciclo/elemento
è sensibilità layout/allineamento branch, nessuna forma
nuova nel loop.

## Strength reduction (issue M65Compiler 1244)

Già presente e verificato in asm: fill/scan sequenziali
page-form con byte basso in Y e alto avanzato a pagina;
mark strided con puntatore elemento + end-pointer,
guardia wrap $FFFF e fallback plain; scan sequenziale
unrolled con puntatore che steppa; bounds test byte alto
prima nelle forme page/strided/compare. Nessuna leva
nuova applicata: gap residuo non misurato su queste forme.

## Poke-induction fill

`while addr < end [poke addr v inc addr]`, `<=` con valore
variabile, e passo costante 2. Prima: 21.0 / 39.7 / 45.1
cicli per elemento. Dopo strength reduction generica
(forma pagina STA (ptr),Y / INY / BNE per passo 1,
puntatore che steppa + confronto end-pointer per passo
costante): **12.0 / 12.0 / 34.7**. Frequenza: fill
frequenti pagano in cicli; clear-graphics una volta a
round paga in byte, quindi un solo corpo gfx-fill
condiviso: hires 1137 -> 1140 byte, clear 126304 ->
108360 cicli (suite Oscar, ratio 1.24 -> 1.06).
