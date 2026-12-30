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

## Group 2: standard input

Asm inspected: read syscall number 3 through the
os-read abstraction, carry-flag shim present. No
termios raw mode (declared in lib/os.cazz): the
terminal stays canonical with echo.

```fish
~/mio_linguaggio_cazzillo/cazz freebsd compile ~/mio_linguaggio_cazzillo/bench/os-lib/os_stdin_probe_freebsd.cazz
printf 'prima riga\n\nseconda\r\nX' | ~/mio_linguaggio_cazzillo/bench/os-lib/os_stdin_probe_freebsd
echo $status
```

Expected output, exit status 0:

```
ok first line
ok first line not eof
ok empty line
ok empty line not eof
ok crlf line stripped
ok read-key byte
ok read-key not eof
ok read-key at eof zero
ok eof declared
ok read-line at eof empty
ok still eof
ok no error at eof
OS STDIN PROBE ALL OK
```

## Group 3: filesystem

Asm inspected: fstatat 552, getdirentries 554,
mkdir 136, rmdir 137, unlink 10, rename 128,
getcwd 326, chdir 12; stat mode offset 24, size
offset 112, dirent reclen offset 16, name offset
24 (the FreeBSD 12 ino64 layouts); carry-flag shim
present. Declared floor: fstatat and the ino64
getdirentries are FreeBSD 12 syscalls; on an older
kernel they return ENOSYS through file-error, a
clean errno, not a crash.

```fish
~/mio_linguaggio_cazzillo/cazz freebsd compile ~/mio_linguaggio_cazzillo/bench/os-lib/os_fs_probe_freebsd.cazz
~/mio_linguaggio_cazzillo/bench/os-lib/os_fs_probe_freebsd
echo $status
ls
```

Expected output, exit status 0, and the temporary
directory empty afterwards (the probe removes
everything it made):

```
ok make-dir
ok make-dir existing refused
ok make-dir errno
ok is-dir? yes
ok is-file? dir no
ok write inside
ok is-file? yes
ok is-dir? file no
ok file-size path
ok file-size missing zero
ok file-size missing errno
ok is-dir? missing no
ok list-dir count
ok list-dir name
ok list-dir no error
ok list-dir missing empty
ok list-dir missing errno
ok rename-file
ok renamed exists
ok old name gone
ok read renamed
ok rename missing refused
ok current-dir nonempty
ok change-dir in
ok current-dir inside longer
ok list inside
ok change-dir back
ok current-dir restored
ok change-dir missing refused
ok remove-dir nonempty refused
ok delete-file
ok delete missing refused
ok delete errno
ok remove-dir
ok dir gone
OS FS PROBE ALL OK
```

## Group 4: exit code, sleep, date and time

Asm inspected: exit 1, clock_gettime 232 with
CLOCK_REALTIME 0, nanosleep 240; carry-flag shim
present. Date/time is UTC, declared: no timezone
database, no local time.

```fish
~/mio_linguaggio_cazzillo/cazz freebsd compile ~/mio_linguaggio_cazzillo/bench/os-lib/os_time_probe_freebsd.cazz
~/mio_linguaggio_cazzillo/bench/os-lib/os_time_probe_freebsd
echo $status
~/mio_linguaggio_cazzillo/cazz freebsd compile ~/mio_linguaggio_cazzillo/bench/os-lib/os_exit_probe_freebsd.cazz
~/mio_linguaggio_cazzillo/bench/os-lib/os_exit_probe_freebsd
echo $status
```

Expected: the time probe prints one `ok` line per
comparison (epoch, leap day 2000-02-29, 2025-12-31,
2100 not leap, live clock in range, sleep measured
between 100 ms and 5 s) and ends with
`OS TIME PROBE ALL OK`, exit status 0. The exit
probe prints only `before exit` and the status is
7.
