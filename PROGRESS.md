# Gabriele Nadia — grafica post-classic
Base a561f74, branch gabriele-nadia-gfx. Piano: cazzillo-gabriele-elena-gfx/GFX-PLAN.md
- 5% worktree creato, piano letto. Baseline in corso: fallback207, check_graphics, Oscar x2.
- 15% baseline post-classic (2 corse Oscar, accordo <0.1%): diag 127210 (398/px),
  Oscar SMC 26675, plain-C 47372; fill r25 187915 vs 54781, r80 662022 vs 194108;
  prg bench 17564, 207 16577 B fallback 8 (half,d1,d2,sqrt r x2,either x3).
  check_graphics OK golden 633413202.
  BUG oracolo host: diag-fast lastcell=0 => linea che parte in cella (0,0)
  non colora mai quella cella (64018/276000 casi, tutti start cella 0; pixel identici).
  D3 dirty-flag lo corregge; checksum probe da verificare.
- 30% diagonale: D3 dirty 127210->121454 (+55B, fix cella 0,0);
  D2 err raddoppiato+soglie ->94823, prg 17406 (-158 vs base);
  D1 major-axis 2 corpi (oracolo host 286k casi 0 mismatch pixel+celle)
  ->80881 (253/px), prg 18406 (+1000B vs D2: tradeoff dichiarato,
  segmenti lander corti => byte pesano; 8 ottanti stimati +~1500B
  per ~-40/px, da respingere se SMC copre il lungo).
  Residuo asm: confronti vs 0 high-first, three-way Byte, err<=t
  via R0/R1, t/dy2/dx2/yb assoluti (11 param oltre pool zp).
  Leve generiche candidate in zpCompareBranchAsm (Byte carry,
  Number vs 0 ORA) da misurare a parte.
- 45% F1 + fallback zero: fill r25 187915->126882, r80 662022->476086
  (rr/dy2 incrementale, either->if, span-bytes either->if, hline lo/hi,
  cond linea->if, ellisse d1/d2 a passi con temporanei Long).
  fallback207 8->0. check_graphics OK, golden 663182129 (probe diag
  da cella 0,0 pen RED: oracolo celle passa, bug chiuso con probe).
  prg bench 17718, 207 17566 (+989 vs base: corpi major).
- 60% fill: F4 half-walk (half2/rem mantenuti, oracolo r0..255 esatto)
  r25 126882->95330, r80 ->358955; F3 sqrt specializzata respinta
  (walk vince, niente sqrt nel percorso Number).
  F2 span dedicato on-screen (addr/celle incrementali, cell-span solo
  a cambio banda, maschere tabella): r25 38831, r80 149863, sotto
  Oscar (54781/194108) pur con celle. MA prg bench 19995 (+2431 vs
  base; corpo onscreen ~2.2KB): fill raro nel lander, tradeoff byte
  da decidere con Perekk. check_graphics OK golden invariato,
  fallback207 0, 207 prg 19756.
- 75% SMC v1: flag --allow-selfmod + header ; requires: [selfmod]
  (errore senza flag verificato, report compilazione, chiave caxx).
  lib/c64-graphics-smc.cazz separata: emitter Cazzillo x-major,
  buffer RAM 160B, zp $02-$0d riservati, cache 1-entry, fallback
  puro fuori dominio. Oracolo scena multi-ottante: fnv SMC=puro=SMC2
  1421919117. Timing/dx: pure 7032/11464/20373/38147/89684,
  miss 23188/24665/27641/33583/51227, hit 5501/6959/9926/15852/33404
  (dx 16..319). Build ~17.7k cicli => crossover ~98px, soglia 96.
  Hit dx319 33404 (104/px con celle) vs Oscar SMC 26675 senza celle,
  plain-C 47372. Emitter a template-copy abbasserebbe soglia.
- 82% SMC template-copy: build 17.7k->4.9k cicli, oracolo fnv
  invariato. miss dx16/32/64/128/319 = 9685/11166/14185/20232/38134
  vs pure 6810/11035/19587/36603/86000: crossover ~33px, soglia 32.
  Hit 4786/6279/9302/15310/33180. Inline emitter respinto (+11KB).
- 88% confronti generici zp (Byte carry singolo CMP, Number vs 0
  ORA): diag 80515->71557 (224/px), fill r25 36574 r80 141818,
  prg bench 19589 (-406), scena/oracolo invariati, probe Byte
  tutte relazioni ok. Delta8 puro e 8 ottanti respinti: SMC copre
  dx>=32, sotto domina setup; byte extra non ripagati in frequenza.
- 100% finale (Oscar suite 2 corse, accordo <0.1%): diag pura
  71559 (224/px) vs Oscar SMC 26672, plain-C 47372; fill r25
  36571 vs 54787 (0.67), r80 141686 vs 194098 (0.73) con celle;
  hline 2911, vline 8021, rect 22097, fill-rect 23323, text 19147.
  prg bench 19589 (+2025 vs base 17564: corpi major ~1KB + span
  onscreen ~2.2KB - confronti generici; tradeoff da Perekk),
  207 19452 fallback 0. check_graphics OK golden 663182129.
  SMC probe finale fnv uguale, dx319 pure 76923 miss 37991 hit
  33210; soglia 32. Nessun gate globale (parent), nessun push.
  Residui dichiarati: SMC solo x-major on-screen, non rientrante;
  t/dy2/dx2 assoluti (param oltre pool zp); target puro 160/px
  non raggiunto (224), coperto da SMC sopra soglia.
