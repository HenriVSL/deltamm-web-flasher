# DeltaMM Web CPS & Flasher

A static site for the AnyTone AT-D878UVII running
[DeltaMM](https://github.com/deltamm-org/firmware):

- **Flasher** (`flash/`): backup of the radio's own data (a quick
  calibration backup, or a complete one with the system area and the
  codeplug as an editor image file), then install
  DeltaMM, or the factory firmware, through the boot loader's update mode
  (power on holding PTT and PF3), over Web Serial. With DeltaMM's loader
  installed (once, through update mode), later updates go over USB with no
  keys: upload, try the new image, keep it or go back (`static/js/flasher/loader.js`).
- **Firmware from GitHub Releases**: the site hosts no firmware. The
  flasher lists the releases of the DeltaMM repositories in
  `data/sources.json` through GitHub's API (`static/js/flasher/github.js`,
  cached in the tab for 10 minutes), links to the files on GitHub, and
  takes the file the visitor downloaded and picks. What decides is the
  image itself: a DeltaMM image whose boot slot is empty, so the boot
  program can be filled in from AnyTone's file, is installed; one that
  matches a listed release is named as that release. Anything else (a
  filled or missing slot) only with Show advanced options ticked.
- **Combiner**: release images ship with the SCT3258 baseband
  boot program left out (`docs/boot-slot.md`). The page cuts it out of the
  visitor's own AnyTone firmware file and fills the slot in the browser,
  so this site never distributes AnyTone code.
- **Codeplug editor** (`codeplug/`): reads and writes the D878UVII
  codeplug over the programming protocol, edits channels, zones,
  contacts, scan lists and roaming, and DeltaMM's own frequency offset
  (its settings record in the codeplug); opens and saves QDMR YAML.

Structure inspired by, and some modules adapted from, the
[DM32 Web CPS & Flasher](https://github.com/donttellmeimcute/dm32-web-cps-flasher)
(MIT). See `NOTICE`.

## Run locally

Web Serial needs `https://` or `localhost`:

```sh
npm run serve        # http://localhost:8080
npm test             # node --test, no dependencies
```

Six tests use files that cannot be in the repository and skip unless
these point at them: `DMM_STOCK_ZIP` (AnyTone's V4.00 release zip),
`DMM_STOCK_CDD` (its .CDD), `DMM_EMPTY_IMAGE` (a DeltaMM `deltamm.bin`
built with the slot empty), `DMM_LOADER_BUILD` (a DMM_LOADER build's
`boards/anytone_d878uv2` folder), `LOADER_SIM` (DeltaMM's `loader_sim`)
and `DMM_REAL_CODEPLUG` (a QDMR YAML codeplug; only its shape is checked).

`tools/dev/radio.mjs` runs the pages' modules against a radio on a serial
port from a terminal (Linux), for hardware tests.

## Publishing a firmware image

Images are attached to a GitHub release of a firmware repository listed in
`data/sources.json` (add a repository there to offer its releases; set
`"prereleases": true` to offer its pre-releases as well). Build DeltaMM
**without** `DMM_STOCK_FIRMWARE` (the slot stays empty) and name the files:

- `DeltaMM_<version>.bin`: the plain image (`deltamm.bin`), for update mode;
- with DeltaMM's loader, from a `DMM_LOADER` build, all three:
  `DeltaMM_<version>_slot.bin` (`deltamm_loader_slot.bin`),
  `DeltaMM_<version>_stub.bin` (`dmm_stub.bin`) and
  `DeltaMM_<version>_loader.bin` (`dmm_loader.bin`).

Check them before attaching them:

```sh
node tools/check_image.mjs DeltaMM_x.y.z.bin DeltaMM_x.y.z_slot.bin DeltaMM_x.y.z_stub.bin DeltaMM_x.y.z_loader.bin
```

It refuses an image whose slot is missing, doubled or filled, a loader set
that is incomplete or carries the slot marker in the stub or the loader,
and a file whose name says another kind; it prints the SHA-256s
(`sha256sum` format, for a `SHA256SUMS` asset). GitHub records each asset's
SHA-256, and the page matches picked files against it. The page uses the
slot image for updates over USB and composes stub + slot image + loader for
the first install, byte for byte as `dmm-radio prepare --loader`.

No `.bin` may be committed here (CI checks it); see `docs/boot-slot.md`.
