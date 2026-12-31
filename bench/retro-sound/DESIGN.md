# Retro sound: SID audit and synthesiser design (Umberto, 2026-12-31)

## Audit of the existing API (lib/c64.cazz)

Minimum SID surface, five words plus wave constants:

- `SID_TRIANGLE 16`, `SID_SAW 32`, `SID_PULSE 64`, `SID_NOISE 128`
- `sid-volume v` — master volume 0..15
- `sid-envelope voice ad sr` — AD/SR register bytes
- `sid-tone voice freq wave` — freq is the SID register value
  (Hz * 16777216 / 985248 PAL), pulse width half, plain envelope
  0x09/0xf0, gate on
- `sid-noise voice freq`
- `sid-off voice` — gate off (control register zeroed)

Users: demos 211, 212, 214, 215. No filter, ring/sync, pulse-width
or read-back words exist on the C64 side, so parity needs none.

## Implemented here (lib/retro-sound.cazz, same names/signatures)

Optional companion file included after lib/retro.cazz, so
programs without sound pay no expansion/snapshot cost for it.
Verified by tests/retro_sound_probe.cazz (separate from the
graphics probe, which keeps its warm .caxx snapshot): render
count, audible, deterministic across reset, noise, silence
after release -- ALL OK. FreeBSD cross-compiled, ELF branded
FreeBSD 10.0, not run on azucena. Note: adding the synth to
lib/retro.cazz or a new include to retro_probe invalidates
the library snapshot and full macro expansion OOMs the
compiler on this host; the separate file/probe shape avoids
that and is the declared structure.

Software synthesiser in Cazzillo, declared approximation, not SID
emulation: triangle/saw/pulse-half/noise-LFSR oscillators, linear
ADSR over the SID rate table, no filter, no ring/sync, no
combined-waveform AND, noise clocked per sample. The words set
voice state like registers; `sid-render buf rate` (x86 extension)
mixes signed 16-bit little-endian mono PCM into a Byte array and
advances state. `retro-sid-reset` restores power-on state.
Probe checks: render count, audible (nonzero), deterministic
across reset, silence after release.

## Output route: OSS + ALSA landed, server still open

Valentina (2026-12-31) implemented candidate 1, OSS
`/dev/dsp`, in lib/retro-sound.cazz: `sid-audio-open rate`
(open, SNDCTL_DSP_SETFMT S16_LE, CHANNELS 1, SPEED, best
effort SETFRAGMENT; request numbers encode identically on
Linux and FreeBSD), `sid-audio-frame samples` (render +
write loop over partial writes, blocking write is the
pacing), `sid-audio-close`, `sid-audio?`, `sid-audio-rate`
(the rate the device settled on). No device: the frame
renders and discards, state advances as if heard, return
false -- declared silence, os-error says why. Probe without
a real device: /dev/null refuses the ioctls and the open
fails declared; the write path is verified through the
declared internal attach seam onto a plain file, byte-sum
equal to sid-render from the same state. Not verified on
azucena yet: that is the real-device check. Remaining
candidates, zero-library syscall style:

1. OSS `/dev/dsp` — native on FreeBSD (azucena), often absent on
   modern Linux (snd-pcm-oss). One open + ioctls, then write PCM
   per frame from sid-render. Smallest code, best FreeBSD story.
2. ALSA hw PCM ioctls on Linux — landed (Zeno, 2026-12-31)
   as the fallback inside sid-audio-open: OSS first, then
   /dev/snd/pcmC0..3D0p direct kernel ioctls, no library.
   hw_params (608 B) / sw_params (136 B) built byte-wise at
   the UAPI offsets measured from sound/asound.h; mono
   S16_LE RW_INTERLEAVED, exact rate with one any-rate
   retry reporting the settled rate, xrun -EPIPE recovered
   with PREPARE (bounded), drain on close. Declared limits:
   hardware device only (no dmix/resample/server, busy
   device refuses), cards 0..3 device 0, Linux-only (on
   FreeBSD the path is absent and fails declared after OSS
   had its turn). Probe without a device: hw/sw encoding
   checked at the UAPI offsets, /dev/null and a missing
   device refused declared, no sink -- 23 checks ALL OK.
   Not yet heard on real hardware: no /dev/snd on this
   host, that check is Perekk's desktop/azucena-adjacent.
3. PulseAudio/PipeWire socket protocol — portable on Linux
   desktops, a real protocol implementation, no FreeBSD twin.

Decision left for Perekk: OSS+ALSA-hw covers azucena and
a Linux desktop with a free hw device; does a sound
server (shared device, resampling) earn its protocol
cost next, or is hw-direct the declared shape?
