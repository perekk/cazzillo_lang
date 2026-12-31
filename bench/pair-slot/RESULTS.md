# Slot pair/array caldo zp (Nadia, base ad862c3)

Slot array/stringa = puntatore+lunghezza 4 byte: ora
shareable e zp-eligible come Long, peso 4x nel pool.
In zp lo slot e' esso stesso il puntatore indiretto:
LICM lo usa diretto `LDA (slot),Y`, niente copia in ZPC
e nessuno slot ZPC consumato; derived reuse non scrive
mai attraverso lo slot variabile.

Probe cicli VICE (100x250, netti): forme statiche gia'
ottimali via LICM, invariati (at-byte 12.2, change 12.9,
alias-at 12.2, at-number 31.8, length 23.5). Beneficio
sui pair dinamici: parametro array in zp elimina la
copia base slot->ZPC a ogni chiamata (~14 cicli) e le
letture descriptor assolute fuori loop; globale calda
entra nella riserva pool quando libera.
Verifica: tests/pair_slot_zp_probe.ts verde, deno check.
Golden/gate all'integrazione.

Taratura peso pool (Paolo, base 033d91c): campione 20
esempi c64 con array compilati a peso pair 1/2/4/8.
Peso 2, 4 e 8 danno allocazioni identiche sul campione
(.prg totale 59602 B, 34 pair piazzati in zp); peso 1
perde un pair e costa +26 B totali. Il peso 4 resta:
dentro il plateau, densita' score/byte pari a uno
scalare, senza scalzare scalari caldi nel campione.
Misura di dimensione/allocazione, non tick: i tick
restano quelli Nadia sopra.
