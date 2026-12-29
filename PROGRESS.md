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
