# Hardware results, 2026-12-09

AT-D878UVII PLUS, boot loader V100. The pages' own modules were driven
from Node over the real serial port (`tools/dev/radio.mjs`); the browser
UI itself (Web Serial in Chrome) is still to be clicked through.

| Step | Result |
| --- | --- |
| Backup on DeltaMM 0.25.0 (flasher code) | Verified; all four parts byte-identical to `dmm-radio backup`; `dmm-radio verify` accepts the unpacked zip. 58 s |
| Codeplug read on DeltaMM (editor code) | 1569 rows in 1.7 s; channel, zone and contact counts, names and frequencies match QDMR's read |
| Flash factory V4.00 from AnyTone's zip (update mode) | 51 s (dmm-radio: ~80 s); the radio starts V4.00 |
| Complete backup on factory firmware | Verified, 32 s; calibration, radio info, system area and codeplug identical to before |
| Codeplug write on factory firmware, changed rows only | **Data loss**: the factory firmware rewrites a whole 128 KB block and keeps only rows sent in that session; the other 695 rows of the channel block read 0xFF. Restored by re-sending the block. Fixed: writes now read and re-send every touched block (`plan.js`) |
| Flash DeltaMM 0.26.0-slot-1, slot filled from the zip in JS | 16.7 s; combined image SHA-256 equals a build-time-filled image; `baseband: running` (SCT3258TD V2.01.07BA), DMR receiving |
| Complete backup on DeltaMM 0.26 | Verified, 60 s; parts identical |
| Codeplug write on DeltaMM, changed row only and whole block | Both: read back shows only the edit; restore gives the original read exactly |
| Restore of settings rows changed by the factory firmware run | 218 rows in block 0x2500000; codeplug identical to the first read |
| Flash a 987 KB loader install set (stub + app + loader) | 60.4 s; DeltaMM 0.25.0 with its loader, image confirmed |
| `dmm-radio update --try`, `confirm` (USB, no keys) | 34 s, trial swap, confirmed; frequency offset kept |
| `dmm-radio check-backup` at the end | The radio's data matches the backup taken at the start |

Notes:

- The factory firmware restarts after every END, also after reads; DeltaMM
  only after writes. Tools must wait for the port to come back.
- Running the factory firmware changed 32 settings rows by itself (zone
  selection, general and extended settings).
- In loader mode the radio has its own USB serial name; give `dmm-radio`
  no `--port` across a restart into the loader.

## DeltaMM loader updates from the page's code (same evening)

| Step | Result |
| --- | --- |
| `loader-info` on DeltaMM 0.25.0 with the loader | Image confirmed, previous kept |
| Update to 0.26.0-loader-1, slot image filled from AnyTone's zip in JS, trial | No keys: restart into the loader, 51 chunks committed in 6.4 s, swap, DeltaMM 0.26.0 running on trial, 35 s in all |
| Start-up of the trial image | `baseband: running`; trial start 2 of 3 |
| Rollback | 28 s; DeltaMM 0.25.0 back, confirmed, frequency offset kept |
| `dmm-radio check-backup`, codeplug read | Radio data matches the backup; codeplug identical to the first read |

Not yet tried: the page itself in Chrome (port picking across the restarts
into and out of the loader), and a first install with the loader from the
page's composition (the earlier 987 KB set came from `dmm-radio prepare`).
