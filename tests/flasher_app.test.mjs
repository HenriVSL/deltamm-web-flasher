// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// Clicks through the flasher page's practice mode (flash/#sim) on a tiny DOM
// stand-in: both backup kinds, a release from the built-in "GitHub" list
// (picked files verified by SHA-256, wrong ones refused) + simulated AnyTone zip, connect (refused while the
// radio is on normally, then in update mode), install, and checks what the
// simulated boot loader received.

import test from "node:test";
import assert from "node:assert/strict";
import { loadBackupFile } from "../static/js/flasher/backup.js";
import { setupPage } from "./flasher_page.mjs";

const { downloads, store, fetched, idle, text, pick, click, advanced, choose } = setupPage("#sim");

test("practice mode: backup, combine, install", async () => {
	await import("../static/js/flasher/app.js");
	await idle();
	const S = globalThis.flasherState;
	assert.equal(S.step, "check");
	await click(/^Continue$/);
	assert.match(text(), /boot loader \(the first 16 KB of its MCU flash, which provides update mode\) is never written/);
	pick("backup-kind", "quick");
	let saved = downloads.length;
	await click(/Connect and back up/);
	assert.ok(S.backup?.backup.verified, S.error);
	assert.equal(S.backup.backup.kind, "quick");
	assert.equal(S.backup.backup.complete, false);
	assert.match(S.backup.fileName, /^D878UVII-calibration-backup-/);
	assert.equal(downloads.length, saved + 1);
	assert.ok(store.get("deltamm-flasher.backups").includes(S.backup.backup.radioId));

	pick("backup-kind", "complete");
	saved = downloads.length;
	await click(/Back up again/);
	assert.ok(S.backup?.backup.verified, S.error);
	assert.equal(S.backup.backup.kind, "complete");
	assert.ok(S.backup.backup.codeplug?.rows > 0, "the codeplug is in the backup");
	assert.match(S.backup.fileName, /^D878UVII-complete-backup-/);
	assert.equal(downloads.length, saved + 1);
	assert.match(text(), /codeplug\.d878img/);
	await click(/Download the codeplug image/);
	assert.equal(downloads.length, saved + 2);
	const loaded = await loadBackupFile(downloads[saved]);
	assert.ok(loaded.verified && loaded.codeplug, loaded.problems.join("; "));
	await click(/^Continue$/);
	assert.equal(S.step, "choose");

	// GitHub's list (built in for the practice mode, no network): the newest release, a pre-release, with its notes as text.
	assert.deepEqual(fetched, [], "the practice mode does not use the network");
	assert.deepEqual(S.releases.map((r) => [r.version, r.prerelease]), [["0.0.1-practice", true], ["0.0.0-practice-old", false]]);
	assert.match(text(), /Newest: DeltaMM 0\.0\.1-practice from practice\/firmware \(pre-release\)/);
	pick("choice", "loader-release");
	assert.match(text(), /pre-release/);
	assert.match(text(), /Practice release\n\nSynthetic images for the practice mode/);
	assert.match(text(), /• DeltaMM_0\.0\.1-practice\.bin: plain image/);
	assert.match(text(), /Download DeltaMM_0\.0\.1-practice_stub\.bin/);
	pick("choice", "factory"); // and back: the release card goes away
	assert.doesNotMatch(text(), /Release notes/);

	// Advanced: DeltaMM without the loader, the plain image picked as downloaded.
	advanced();
	pick("choice", "release");
	assert.match(text(), /Version: /);
	const plainName = "DeltaMM_0.0.1-practice.bin";
	let saved2 = downloads.length;
	await click(/Download DeltaMM_0\.0\.1-practice\.bin/);
	assert.equal(downloads.length, saved2 + 1, "the practice file is offered as a download");
	// A file that matches nothing is refused, with the way to own builds.
	const changed = S.sim.files[plainName].slice();
	changed[1000] ^= 1;
	await choose([new File([changed], plainName)]);
	assert.match(S.error, /does not match any DeltaMM file of the releases listed from GitHub \(practice\/firmware\)/);
	assert.match(S.error, /Show advanced options and choose My own build/);
	assert.equal(S.base, null);
	// A verified file of the wrong kind.
	await choose([new File([S.sim.files["DeltaMM_0.0.1-practice_slot.bin"]], "DeltaMM_0.0.1-practice_slot.bin")]);
	assert.match(S.error, /slot\.bin \(SHA-256 verified\) is DeltaMM 0\.0\.1-practice's image for the loader's slot, not the plain image/);
	// The older release's file, picked while the newest is shown: verified as what it is.
	await choose([new File([S.sim.files["DeltaMM_0.0.0-practice-old.bin"]], "renamed.bin")]);
	assert.equal(S.base?.verified, "DeltaMM 0.0.0-practice-old from practice/firmware, SHA-256 verified", S.error);
	assert.equal(S.releaseIndex, 1);
	// The right one.
	await choose([new File([S.sim.files[plainName]], plainName)]);
	assert.equal(S.base?.verified, "DeltaMM 0.0.1-practice from practice/firmware (pre-release), SHA-256 verified", S.error);
	assert.match(text(), /✓ DeltaMM 0\.0\.1-practice from practice\/firmware \(pre-release\), SHA-256 verified/);
	assert.equal(S.base.slot.state, "empty", S.error);
	assert.equal(S.plan, null, "waits for the AnyTone file");
	await click(/simulated AnyTone/);
	assert.equal(S.plan.boot, "filled", S.error);
	const before = downloads.length;
	await click(/combined image/);
	await click(/dmm-radio flash/);
	assert.equal(downloads.length, before + 2);
	await click(/^Continue$/);

	await click(/^Connect$/);
	assert.match(S.error, /did not answer in update mode/);
	assert.equal(S.sim.radio.frames, 0);
	await click(/switch on in update mode/);
	await click(/^Connect$/);
	assert.equal(S.step, "install", S.error);
	assert.match(text(), /update mode \(hold PTT \+ PF3 while switching the radio on\) always remains/);
	const plan = S.plan;
	const radio = S.sim.radio;
	await click(/^Install /);
	assert.equal(S.step, "done", S.installError ?? S.error);
	assert.ok(radio.finished);
	assert.deepEqual(radio.flash.subarray(0, plan.image.length), plan.image);
});
