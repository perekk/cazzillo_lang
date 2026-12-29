# cc65/TGI hi-res graphics comparison

Third side of the Oscar64 comparison in `../oscar-gfx/`:
same scenes, parameters, repetitions, bitmap `$E000`
and CIA2 cycle counter, written against the public
`tgi.h` API with the `c64-hi` driver (320x200, two
colours) linked statically.

Build cc65 from the official sources first (outside
this repo), then:

    source ~/workspace/cazzillo-test-env/setup.sh
    deno run --allow-all bench/cc65-gfx/run_compare_cc65.ts

`CC65_HOME` overrides the cc65 tree (default
`~/workspace/cc65-src`), `OSCAR64` the Oscar64 binary.
Results land in `RESULTS.md` here; asymmetries and
non-equivalent rows (filled circle, text) are declared
there, with the driver-source evidence.
