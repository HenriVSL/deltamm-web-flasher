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
- **Combiner**: published DeltaMM images ship with the SCT3258 baseband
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

Build DeltaMM **without** `DMM_STOCK_FIRMWARE` (the slot stays empty), then:

```sh
node tools/import_firmware.mjs <path/to/DeltaMM_x.y.z.bin> --version x.y.z
```

It refuses an image whose slot is missing or filled, copies it to
`firmware/d878uv2/` and adds it to `data/releases.json`.

To offer DeltaMM's loader with the release, add the three files of a
`DMM_LOADER` build (also without `DMM_STOCK_FIRMWARE`):

```sh
node tools/import_firmware.mjs <DeltaMM_x.y.z.bin> --version x.y.z \
    --slot <build>/deltamm_loader_slot.bin --stub <build>/dmm_stub.bin --loader <build>/dmm_loader.bin
```

The page uses the slot image for updates over USB and composes stub + slot
image + loader for the first install, byte for byte as
`dmm-radio prepare --loader`. `node tools/import_firmware.mjs --check`
checks every listed file.
