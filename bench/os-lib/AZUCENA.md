# OS base library probes on azucena (FreeBSD)

FreeBSD is **not** declared verified until these run
natively on azucena. Here each probe was only
cross-compiled for the freebsd target and the
generated asm inspected (syscall numbers, flag
values, struct offsets, carry-flag error shim,
static ELF branded for FreeBSD 10.0). The portable
libraries `lib/os.cazz` and `lib/file.cazz` are
byte-identical for both systems; each
`bench/os-lib/*_freebsd.cazz` is the matching
`tests/os_*_probe.cazz` with the one include line
changed from `lib/linux.cazz` to `lib/freebsd.cazz`.

On azucena, in the repo, with fish:

```fish
cd ~/mio_linguaggio_cazzillo
git pull
mkdir -p /tmp/os-probe
cd /tmp/os-probe
```

(Adjust the repo path to where the checkout lives.
Compile each probe from the repo, then run the
binary from the temporary directory: the probes
create and remove their own files there.)

## Group 1: arguments and environment

Asm inspected: `_start` stores rdi (the FreeBSD
argc/argv/envp vector) into `__cazz_os_vector`;
Linux stores rsp instead, the declared entry
difference.

```fish
~/mio_linguaggio_cazzillo/cazz freebsd compile ~/mio_linguaggio_cazzillo/bench/os-lib/os_args_probe_freebsd.cazz
env CAZZILLO_PROBE=valore ~/mio_linguaggio_cazzillo/bench/os-lib/os_args_probe_freebsd uno "due tre"
echo $status
```

Expected output, exit status 0:

```
ok args count
ok args first
ok args second with space
ok program-name nonempty
ok get-env declared
ok get-env absent empty
ok env nonempty
OS ARGS PROBE ALL OK
```
