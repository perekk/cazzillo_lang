# Either con definizioni scalari in zp (Fabio, 2026-12-31)

Causa radice audit either-and: non pressione registri in
se', ma `compileEitherZpRegister` rifiutava qualsiasi ramo
con definizioni. Le either grafiche on-screen definiscono
locali scalari nei rami, quindi cadevano classic con
PUSH16/POP16 (84 reali in 207, audit Jacopo).

Fix: definizioni scalari `lit_word` nei rami compilano via
compileNode come assegnazioni a slot gia' allocati;
definizioni funzione (`ref_block`) e struct restano fallback
classic dichiarato.

Misure compilazione C64:

- 207 graphics: .prg 23025 -> 21257 B (-1768), JSR PUSH16
  86 -> 0, JSR POP16 34 -> 0 (conteggi grep asm).
- 212 lander: .prg 27834 B, PUSH16 0, POP16 1
  (audit: 28 reali prima).

Verifica: `tests/check_graphics.ts` oracle bitmap+celle
verde, tutti i bench primitivi riportati;
`tests/either_defs_probe.ts` 3/3 oracle, either-zp x4
(annidata inclusa), nessun PUSH16 nel probe; deno check.
Golden completo e gate skip dichiarati: diff asm atteso
ampio ma locale a either con definizioni, refresh golden
una volta sola in integrazione.
