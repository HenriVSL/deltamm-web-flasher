# The baseband boot slot

The D878UVII's DMR baseband chip (SCT3258) needs a 2 KB boot program made
for that chip, loaded into it at every power-on. That program is AnyTone's
code, so published DeltaMM images ship with an **empty slot** for it, and
the flasher fills the slot in the browser from the visitor's own factory
firmware file. Nothing of AnyTone's is hosted here or sent anywhere.

## Slot format (version 1)

The slot is one object in the image's read-only data, 4-byte aligned,
2080 bytes. All numbers are little-endian.

| Offset | Size | Field | Empty | Filled |
| --- | --- | --- | --- | --- |
| 0 | 16 | magic, ASCII `DMM-SCT3258-BOOT` (no NUL) | same | same |
| 16 | 4 | format version | 1 | 1 |
| 20 | 4 | capacity in bytes | 2048 | 2048 |
| 24 | 4 | length of the boot program | 0 | 2048 |
| 28 | 4 | CRC-32 (zlib) of the 2048 data bytes | 0 | CRC |
| 32 | 2048 | the boot program | all 0x00 | program |

The magic occurs exactly once in an image. A tool that fills the slot
refuses an image where it finds the magic zero or several times, a
version other than 1, a capacity other than 2048, or a slot that is
already filled.

The firmware uses the program only when length = capacity and the CRC
matches. Otherwise the baseband chip does not start, and since FM receive
audio also passes through it, the radio has no receive audio at all
(neither DMR nor FM; beeps still work). An image with an empty slot is
for testing only.

## Where the program comes from

The visitor picks the factory firmware they downloaded from AnyTone: the
release `.zip`, or the `.CDD` from it. The page identifies the `.CDD` by
its SHA-256, cuts 2048 bytes at the known offset and checks them against
the program's SHA-256 before using them.

| Factory file | SHA-256 of the `.CDD` | Offset |
| --- | --- | --- |
| D878UVII V4.00 | `8f840cfcfc1bb9acab65429ced211481eeb80079725ec46cf225afce071afeeb` | 0xD9CC6 |

SHA-256 of the 2048-byte program itself:
`743515b9f7cd90737c1fff29b652b7558bc5a56487ec38df4fdea8877e7a619a`
(the firmware build's `cmake/BasebandBootBlob.cmake` checks the same
bytes, hashed as lowercase hex text:
`3189bb6f78fd306641d98c4de2fe0da549d8323a88419ff6e9b65eb414077727`).

## Published images

The site hosts no images. They are assets of GitHub Releases in the
firmware repositories listed in `data/sources.json` (with `"prereleases":
true` a repository's pre-releases are offered too, labelled so). The
flasher recognises these asset names and ignores every other asset:

| Asset | What it is | From a build |
| --- | --- | --- |
| `DeltaMM_<version>.bin` | plain image for update mode | `deltamm.bin` |
| `DeltaMM_<version>_slot.bin` | the app for DeltaMM's loader slot (update over USB) | `deltamm_loader_slot.bin` (DMM_LOADER) |
| `DeltaMM_<version>_stub.bin` | the loader's stub | `dmm_stub.bin` (DMM_LOADER) |
| `DeltaMM_<version>_loader.bin` | the loader | `dmm_loader.bin` (DMM_LOADER) |

`<version>` uses letters, digits, `.`, `+` and `-`. The loader's files
count only as a set of three in one release; a release may carry the plain
image, the set, or both. All are built **without** `DMM_STOCK_FIRMWARE`,
so the slot is empty. Before attaching them, run

```sh
node tools/check_image.mjs DeltaMM_<version>.bin DeltaMM_<version>_slot.bin DeltaMM_<version>_stub.bin DeltaMM_<version>_loader.bin
```

It checks each file as what its info block says it is: the slot present
exactly once and empty in the plain image and the slot image, the image
check, the kind matching the name, no slot marker in the stub or the
loader, and the first-install image composed from the set. It prints the
SHA-256s in `sha256sum` format, for a `SHA256SUMS` asset.

GitHub's API gives each asset's SHA-256 (`digest`), and the page lists
them, but it cannot download the files (GitHub serves them without CORS).
The visitor downloads the file from the release and picks it. The page
accepts any DeltaMM image whose boot slot is present once and empty, so
the boot program can be filled in from AnyTone's file; a file whose
SHA-256 equals a listed asset is named as that release, others as "not one
of the listed releases". It then fills the slot and checks the filled image
(stack pointer in RAM, reset handler inside the image, size below the radio
data at 0x080F5800) before flashing it to 0x08004000. An image with the slot
filled or missing is installed as it is only with Show advanced options
ticked; a repeated or damaged slot is always refused.

A release's images for DeltaMM's loader work the same way: the app for the loader's slot carries the empty slot and
is filled in the browser, both for an update over USB and before the page
composes the first-install image (stub, app, loader). The stub and the
loader never carry the slot. No CRC over the app is stored in it, so
filling the slot needs nothing else: the CRCs the loader checks are taken
when the image is uploaded, and the first-install image's only stored
CRC-32 is the loader's own, appended after the loader.
