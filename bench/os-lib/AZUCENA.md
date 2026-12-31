# OS base library probes on azucena (FreeBSD)

FreeBSD was declared verified on 2026-12-31, when
all five groups below ran natively on azucena at
main e288c7f and printed ALL OK. Before that run
each probe was only cross-compiled for the freebsd
target and the generated asm inspected (syscall
numbers, flag values, struct offsets, carry-flag
error shim, static ELF branded for FreeBSD 10.0). The portable
libraries `lib/os.cazz` and `lib/file.cazz` are
byte-identical for both systems; each
`bench/os-lib/*_freebsd.cazz` is the matching
`tests/os_*_probe.cazz` with the one include line
changed from `lib/linux.cazz` to `lib/freebsd.cazz`.

On azucena, in the repo, with fish:

```fish
cd ~/src/mio_linguaggio_cazzillo
git pull
mkdir -p /tmp/os-probe
cd /tmp/os-probe
```

(Adjust the repo path to where the checkout lives.
The cazz wrapper resolves its own directory, so it
compiles from any working directory; run the
binaries from the temporary directory, where the
probes create and remove their own files.)

## Group 1: arguments and environment

Asm inspected: `_start` stores rdi (the FreeBSD
argc/argv/envp vector) into `__cazz_os_vector`;
Linux stores rsp instead, the declared entry
difference.

```fish
~/src/mio_linguaggio_cazzillo/cazz freebsd compile ~/src/mio_linguaggio_cazzillo/bench/os-lib/os_args_probe_freebsd.cazz
env CAZZILLO_PROBE=valore ~/src/mio_linguaggio_cazzillo/bench/os-lib/os_args_probe_freebsd uno "due tre"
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
~/src/mio_linguaggio_cazzillo/cazz freebsd compile ~/src/mio_linguaggio_cazzillo/bench/os-lib/os_stdin_probe_freebsd.cazz
printf 'prima riga\n\nseconda\r\nX' | ~/src/mio_linguaggio_cazzillo/bench/os-lib/os_stdin_probe_freebsd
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
~/src/mio_linguaggio_cazzillo/cazz freebsd compile ~/src/mio_linguaggio_cazzillo/bench/os-lib/os_fs_probe_freebsd.cazz
~/src/mio_linguaggio_cazzillo/bench/os-lib/os_fs_probe_freebsd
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
~/src/mio_linguaggio_cazzillo/cazz freebsd compile ~/src/mio_linguaggio_cazzillo/bench/os-lib/os_time_probe_freebsd.cazz
~/src/mio_linguaggio_cazzillo/bench/os-lib/os_time_probe_freebsd
echo $status
~/src/mio_linguaggio_cazzillo/cazz freebsd compile ~/src/mio_linguaggio_cazzillo/bench/os-lib/os_exit_probe_freebsd.cazz
~/src/mio_linguaggio_cazzillo/bench/os-lib/os_exit_probe_freebsd
echo $status
```

Expected: the time probe prints one `ok` line per
comparison (epoch, leap day 2000-02-29, 2025-12-31,
2100 not leap, live clock in range, sleep measured
between 100 ms and 5 s) and ends with
`OS TIME PROBE ALL OK`, exit status 0. The exit
probe prints only `before exit` and the status is
7.

## Group 5: TCP sockets and poll

Asm inspected: accept 30, getsockname 32, socket
97, connect 98, bind 104, setsockopt 105, listen
106, poll 209, SOL_SOCKET 65535, SO_REUSEADDR 4,
sockaddr_in length byte 16 then family byte 2,
port big-endian at offset 2; carry-flag shim
present, including the new syscall6 word. IPv4
dotted-quad only, no DNS: declared in lib/os.cazz.

```fish
~/src/mio_linguaggio_cazzillo/cazz freebsd compile ~/src/mio_linguaggio_cazzillo/bench/os-lib/os_socket_probe_freebsd.cazz
~/src/mio_linguaggio_cazzillo/bench/os-lib/os_socket_probe_freebsd
echo $status
```

Expected: one `ok` line per comparison (listen on
an ephemeral port, connect, accept, send/recv both
ways, poll readable and poll timeout, localhost,
end-of-stream, refused connect, malformed host)
ending with `OS SOCKET PROBE ALL OK`, exit
status 0. The probe is one process talking to
itself over loopback; it needs no network and no
fixed port.

## Group 6: Unix-domain sockets

Asm inspected: socket 97 with AF_UNIX 1,
sockaddr_un length byte then family byte, path at
offset 2, capacity 103; carry-flag shim present.
Filesystem paths only, no abstract namespace.

```fish
cd ~/src/mio_linguaggio_cazzillo
./cazz freebsd compile bench/os-lib/os_unix_probe_freebsd.cazz
cd /tmp/os-probe
~/src/mio_linguaggio_cazzillo/bench/os-lib/os_unix_probe_freebsd
echo $status
ls
```

Expected: one `ok` line per comparison (listen,
connect, accept, send/recv both ways, close,
delete, refused connect, overlong path) ending
with `OS UNIX PROBE ALL OK`, exit status 0, and
the temporary directory empty afterwards.

## Group 7: X11 window

Asm inspected: the Unix socket foundation of
group 6 under lib/x11.cazz (pure protocol, zero
libraries). Not verified on FreeBSD until this
runs natively in the i3 session on azucena,
where DISPLAY and ~/.Xauthority are the real
ones. The probe opens DISPLAY, maps a 320x200
window, fills a red rectangle, reads the pixel
back with GetImage and waits for Expose.

```fish
cd ~/src/mio_linguaggio_cazzillo
./cazz freebsd compile bench/os-lib/x11_probe_freebsd.cazz
./bench/os-lib/x11_probe_freebsd
echo $status
./cazz freebsd compile examples/x86/219_X11_window.cazz
./examples/x86/219_X11_window
```

Expected: the probe ends with `X11 PROBE ALL OK`,
exit status 0. The demo opens a window with
coloured rectangles and closes on any key,
click or window-manager close, printing
`finestra aperta...` then `chiusa`.

## Group 8: retro graphics

Asm inspected: the Unix socket foundation of
group 6 under lib/x11.cazz PutImage and
lib/retro.cazz (320x200 Byte framebuffer, 256
entry RGB24 palette, fractional nearest scaling
with letterbox), plus XKB GetMap keymap (core
and evdev fallback) and MIT-SHM presentation
over SysV shm (FreeBSD shmat 228, shmctl 229,
shmdt 230, shmget 231; PutImage fallback when
the server refuses). Not verified on FreeBSD until
this runs natively in the i3 session on azucena.
The probe opens a 777x555 window, no exact
multiple of 320x200, presents, and reads pixels
back with GetImage.

```fish
cd ~/src/mio_linguaggio_cazzillo
./cazz freebsd compile bench/os-lib/retro_probe_freebsd.cazz
./bench/os-lib/retro_probe_freebsd
echo $status
./bench/os-lib/retro_probe_freebsd timing
./cazz freebsd compile examples/x86/220_retro_balls.cazz
./examples/x86/220_retro_balls
./cazz freebsd compile examples/x86/221_retro_sprites.cazz
./examples/x86/221_retro_sprites
```

Expected: the probe ends with
`RETRO PROBE ALL OK`, exit status 0; timing
prints present ms/frame at 1280x800, 1000x700
and 777x555. The probe also covers software sprites (wrap,
priority, collisions, instance 255). The demos
show bouncing balls and 64 orbiting sprites in
the retro framebuffer, survive i3 tiling
resizes, and closes on any key, click or
window-manager close. Note: the demos include
lib/linux.cazz; change that one include to
lib/freebsd.cazz before compiling on azucena.

## Group 9: native graphics and sound

Native mode (lib/native.cazz, Zeno): system
resolution RGB24 immediate drawing over X11,
core-font text, resize through ConfigureNotify,
explicit double buffering with partial and
dirty-list present, pixmap surfaces blitted to
the window or composed into the buffer. The
FreeBSD probe is the full native probe with
only the twin include swapped.
Sound (lib/retro-sound.cazz): sid-audio-open
tries OSS /dev/dsp first (native here), then
ALSA hw ioctls (Linux-only, absent path here
fails declared). The sound probe checks the
declared refusals and the write seam; hearing
it needs a program that opens the device --
demo 223 is silent, the retro demos carry the
SID words. Not verified on FreeBSD until this
runs natively in the i3 session on azucena.

```fish
cd ~/src/mio_linguaggio_cazzillo
./cazz freebsd compile bench/os-lib/native_probe_freebsd.cazz
./bench/os-lib/native_probe_freebsd
echo $status
./cazz freebsd compile bench/os-lib/retro_sound_probe_freebsd.cazz
./bench/os-lib/retro_sound_probe_freebsd
./cazz freebsd compile examples/x86/223_native_interface.cazz
./examples/x86/223_native_interface
```

Expected: `NATIVE PROBE ALL OK` and
`RETRO SOUND PROBE ALL OK`, exit status 0.
The demo shows a panel and button at the real
window size, redraws on resize, counts button
clicks, closes on key or window-manager close.
Note: the demo includes lib/linux.cazz; change
that one include to lib/freebsd.cazz before
compiling on azucena.
