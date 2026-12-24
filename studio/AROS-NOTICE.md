# AROS firmware notice (Cazzillo Studio, Amiga target)

The Amiga target in Cazzillo Studio boots its `.adf` images
on the free AROS Kickstart replacement. No proprietary
Commodore Kickstart ROM is hosted in this repository, served
by the studio, or required to run it.

## Where the firmware comes from

The replacement is the one built into the libretro PUAE core
that EmulatorJS serves from its CDN
(`https://cdn.emulatorjs.org/4.2.3/data/`, the same pinned
release the other studio targets use). The studio selects it
explicitly with the core option `puae_kickstart: "AROS"` in
`emulator-amiga.html`; nothing is downloaded from anywhere
else, and no BIOS file (`EJS_biosUrl`) is set. The core
describes the option itself: "'AROS' is a built-in
replacement with fair compatibility."

The desktop pipeline does the same thing through FS-UAE,
whose built-in AROS ROM boots the same ADF images when no
`kickstart_file` is configured (see `docs/amiga-plan.md`).

## Licence

AROS, the AROS Research Operating System, is copyright the
AROS Development Team and contributors and is distributed
under the AROS Public License (APL) version 1.1, based on
the Mozilla Public License. The full licence text is at
https://aros.sourceforge.io/license.html and the source code
is available from the official AROS repository,
https://github.com/aros-development-team/AROS (project site:
https://aros.sourceforge.io/). The firmware binary reaches
the browser unmodified, as part of the PUAE core, under that
licence; this notice records its provenance and terms as the
licence requires.

AROS is a trademark of its respective owners; Commodore and
Amiga are trademarks of their respective owners. Neither is
affiliated with this project.
