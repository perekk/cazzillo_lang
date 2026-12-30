# File library probe on azucena (FreeBSD)

FreeBSD is **not** declared verified until this runs
natively on azucena. Here the same probe was only
cross-compiled for the freebsd target and the
generated asm inspected: openat 499, read 3, write 4,
close 6, lseek 478, open-write flags 1537
(O_WRONLY 1 | O_CREAT 512 | O_TRUNC 1024),
open-append flags 521 (1 | 512 | O_APPEND 8),
carry-flag error shim present, static ELF branded
for FreeBSD 10.0. `lib/file.cazz` is byte-identical
for both systems; only the include line differs
(`bench/file-lib/file_lib_probe_freebsd.cazz` is
`tests/file_lib_probe.cazz` with that one line
changed).

On azucena, in the repo, with fish:

```fish
cd ~/mio_linguaggio_cazzillo
git pull
mkdir -p /tmp/file-probe
./cazz freebsd compile bench/file-lib/file_lib_probe_freebsd.cazz
cd /tmp/file-probe
~/mio_linguaggio_cazzillo/bench/file-lib/file_lib_probe_freebsd
echo $status
```

(Adjust the repo path to where the checkout lives;
the probe writes `probe.txt`, `probe.bin` and
`probe-fine.bin` in the current directory, hence
the temporary directory.)

Expected output, line by line, exit status 0:

```
ok write-file
ok read-file
ok append-file
ok read after append
ok exists yes
ok exists no
ok exists error errno
ok write-file bytes
ok read-file-bytes identical
ok append bytes
ok appended size
ok appended tail
ok open-write
ok write piece 1
ok write piece 2
ok close-write
ok open-read
ok file-size
ok read piece
ok seek-file
ok read after seek
ok read at eof empty
ok eof no error
ok close-read
ok missing read empty
ok missing read errno
ok write bad dir
ok write bad dir errno
ok open missing refused
ok close invalid false
FILE PROBE ALL OK
```
