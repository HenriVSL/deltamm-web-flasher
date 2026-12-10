# Radio checklist (first hardware run)

Nothing here has run against a real radio yet; every test so far used the
simulators. Run in Chrome or Edge on `http://localhost:8080`
(`npm run serve`). Keep `dmm-radio` and the factory V4.00 files at hand
as the way back.

## 0. Before anything

- [ ] A verified `dmm-radio backup` of the radio exists.
- [ ] The codeplug is saved (QDMR YAML or `.rdt`).

## 1. Flasher: backup step

- [ ] Radio on normally (DeltaMM): the page finds the port and reads the backup.
      If the radio data area times out under DeltaMM, note which area.
- [ ] Same with the factory firmware.
- [ ] Unpack the downloaded backup zip and run `dmm-radio check-backup` on it:
      it matches the existing backup.

## 2. Flasher: combine and install

- [ ] The release list from GitHub appears (newest release, its notes);
      Download from GitHub opens the file in a new tab; picking it shows
      "DeltaMM <version> from <repo>, SHA-256 verified". A changed copy of
      the file is refused with the hint to My own build.
- [ ] That release + the AnyTone V4.00 **zip**: the page reports the boot
      program found and verified. Download the combined `.bin`; its SHA-256
      matches `dmm-radio prepare` on the same two files.
- [ ] Same with the `.CDD` alone instead of the zip.
- [ ] Update mode (PTT + PF3 at power-on): the page identifies `D878UV2`
      and the boot loader version.
- [ ] Flash. Progress runs to the end; the radio restarts into DeltaMM.
- [ ] Log port: `baseband: running`. DMR receive and FM receive audio work.
- [ ] Connect while the radio is on normally (not update mode): the page
      refuses and sends no frames.
- [ ] Unplug the cable mid-flash: the page names the address where it
      stopped; the radio stays in update mode; flashing again succeeds.
- [ ] "Try again" after a stop: note what the boot loader does with a
      second `UPDATE` on the same port.
- [ ] Factory firmware (the AnyTone zip) as-is, then DeltaMM again.

## 2b. Flasher: DeltaMM's loader

The modules ran against the C++ `loader_sim` (`tests/flasher_loader_cxx.test.mjs`,
and `tools/dev/radio.mjs update/confirm/rollback/loader-info --port <pty>`);
not yet against a radio, and the Chrome port selection not at all.

- [ ] Install DeltaMM with the loader (update mode): the composed image's
      SHA-256 equals `dmm-radio prepare --loader`'s `.CDD` for the same
      three files (download the `.bin` from the page); the radio starts
      DeltaMM and `dmm-radio info` shows the loader, image confirmed.
- [ ] "Check the radio": factory firmware, DeltaMM without the loader and
      DeltaMM with the loader are told apart.
- [ ] Update over USB: Restart into the loader; Chrome asks again for the
      "DeltaMM loader" port (Select the radio in loader mode); upload,
      commit as a trial; after the swap the page finds DeltaMM again by
      itself (or after Select the radio); Keep it. The second update finds
      the loader without asking.
- [ ] Trial fallback: update as a trial, switch the radio off and on three
      times without Keep it: the previous image comes back, the page names
      the fallback.
- [ ] Go back after Keep it; Go back again swaps once more.
- [ ] Unplug the cable during the upload; plug it in, Select the radio in
      loader mode again, upload: the page reports the chunks already there.
- [ ] `radio.mjs update --release <DeltaMM_v_slot.bin> --factory <zip>` and `confirm`,
      `rollback`, `loader-info` on the radio.

## 3. Codeplug editor

- [ ] DeltaMM, radio on normally: Read from radio. Counts of channels,
      zones, contacts and roaming entries match QDMR's read.
- [ ] Export QDMR YAML; open it in QDMR 0.15.1: same content.
- [ ] Change one channel name and one frequency; Write. The summary
      lists only those rows as changed and says how many rows of their
      128 KB blocks are sent again. Read again (and with QDMR): only that
      changed.
- [ ] Add a channel to a zone, add a contact, delete a contact no channel
      uses; write; read back with QDMR: tables consistent, DeltaMM shows
      the contact name on a call.
- [ ] Roaming: edit a roaming channel; DeltaMM's roaming still works.
- [ ] Interrupt a write (unplug): the radio keeps the old codeplug
      (DeltaMM's copy-per-block writer).
- [ ] Factory firmware: read only first, compare with the CPS/QDMR. Write
      a one-field change only after the read matches. It rewrites every
      128 KB block written to and keeps only the rows sent in that session
      (a one-row write once erased the rest of the channel block): read
      back every row of the touched block, all unchanged but the edit
      (`tools/dev/radio.mjs edit-test`).
