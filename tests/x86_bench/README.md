# x86-64 stage-5 benchmarks

Identical data and algorithm on both sides, no inline
asm anywhere, checksum output compared as the
equivalence proof. Cazzillo for linux (GNU as + ld,
static, no libc) against gcc 13.3.0 `-O2` (and `-O3`
as a declared reference). Run with:

```sh
. ~/workspace/cazzillo-test-env/setup.sh
deno run --allow-all tests/x86_bench/run_bench.ts 15
```

Timing is repeated native runs including process
start, median reported, on a shared 4-core host
(load around 1-2 during the stage); treat the last
digit as noise, the ratios as the signal.

## Baseline (before stage-5 levers, 9 runs)

| bench | checksum | Cazzillo ms | gcc -O2 ms | ratio |
|---|---:|---:|---:|---:|
| sieve | 9592 | 40.3 | 7.9 | 5.12x |
| crc16 | 59620 | 178.1 | 30.8 | 5.79x |
| sort | 721687977 | 313.6 | 269.1 | 1.17x |
| matmul | 868087394 | 102.1 | 16.4 | 6.21x |
| calls | 565667 | 40.4 | 36.7 | 1.10x |

Binary sizes: Cazzillo 10,400-10,616 bytes static,
gcc 15,968-16,056 bytes dynamic.

## Final (after stage-5 levers, 15 runs)

| bench | checksum | Cazzillo ms | gcc -O2 ms | gcc -O3 ms | ratio |
|---|---:|---:|---:|---:|---:|
| sieve | 9592 | 17.7 | 8.9 | 9.4 | 1.99x |
| crc16 | 59620 | 98.4 | 31.2 | 31.1 | 3.16x |
| sort | 721687977 | 115.9 | 256.5 | 261.3 | 0.45x |
| matmul | 868087394 | 35.7 | 16.9 | 20.7 | 2.11x |
| calls | 565667 | 38.4 | 36.3 | 36.4 | 1.06x |

Levers kept, each measured before/after on this
harness: direct memory operands for variable slots,
simple right operands without spill, comparison
branch fusion, hot scalar globals in callee-saved
registers, scaled-index array addressing, direct
array base for pure at/change, fused self-operation
on promoted globals. Inlining was measured by its
ceiling (hand-inlined calls variant: no gain, the
modulo division dominates) and dropped.

## Audit note (2026-12-24, sort result)

The sort 0.45x ratio above is not evidence that the
backend beats gcc on branchy array code. An audit
prompted by an external critique found the cause in
gcc's SLP vectorization of the compare-swap pair:
16-byte XMM load, extraction to GP registers for the
compare, shuffle and 16-byte store on swap, so the
next iteration's load overlaps the previous store
offset by 8 bytes and store-to-load forwarding
fails on every swap. Variants with static array,
restrict, int elements and -march=native all kept
the ~2x gap; the same original C with
-fno-tree-slp-vectorize runs in 97.0 ms against
Cazzillo 117.2 ms (1.21x behind gcc at equal 8-byte
element width), and an int+static+restrict scalar
variant in 48.5 ms at half the memory traffic.
No cmov anywhere; all sides branch on the swap.
perf stat was unavailable in the audit environment,
so cycles/branch-misses were not measured. The C
source is fair and idiomatic as written and is
unchanged; the honest sort number is 1.21x behind
scalar gcc -O2 at equal width. The pessimization
was observed with gcc 13.3.0; other releases may
already avoid it, so the result is version-scoped,
not universal. The 48.5 ms int scalar variant
matters beyond the equal-width comparison: at
4-byte elements scalar C is 2.4x faster than
8-byte Cazzillo, so narrower element types, if the
language grows them, are the real target. The
Cazzillo inner loop is also longer than it needs
to be: base reload, spills and a bounds check on
every change. The bounds check is a language
guarantee, so the lever is hoisting it out of the
loop when the index is provably in range, not
removing it.
