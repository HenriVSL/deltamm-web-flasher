// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// Clicks through the flasher page's practice mode with DeltaMM's loader
// (flash/#sim=loader): check what the radio runs, update over USB as a trial
// (the loader re-enumerates: select it, find DeltaMM again by itself), a start
// counted, Keep it; an upload cut by a pulled cable and resumed, Go back; an
// own image that crashes and the loader's fallback; a plain image refused; and
// the first install with the loader through update mode.

import test from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "../static/js/bytes.js";
import { makeSimImage, makeSimSlotImage } from "../static/js/flasher/sim.js";
import { setupPage } from "./flasher_page.mjs";

const { all, idle, text, pick, click, until, advanced, choose, fetched } = setupPage("#sim=loader");

test("practice mode: update over USB with DeltaMM's loader", async () => {
	await import("../static/js/flasher/app.js");
	await idle();
	const S = globalThis.flasherState;
	const radio = S.sim.radio;
	radio.restartMs = 30;
	assert.equal(radio.firmware, "loader");
	await click(/^Continue$/);
	pick("backup-kind", "quick");
	await click(/Connect and back up/);
	assert.ok(S.backup?.backup.verified, S.error);
	await click(/^Continue$/);
	assert.equal(S.step, "choose");

	// What the radio runs; the update over USB is chosen for it.
	await click(/Check the radio/);
	assert.equal(S.running.kind, "loader-app", S.error);
	assert.match(text(), /DeltaMM 0\.0\.0-practice with its loader/);
	assert.equal(S.choice, "usb");
	// The release's plain image is the wrong file for an update over USB.
	const sim = (name) => new File([S.sim.files[name]], name);
	await choose([sim("DeltaMM_0.0.1-practice.bin")]);
	assert.match(S.error, /plain image .*not the image for the loader's slot\. Update DeltaMM needs DeltaMM_0\.0\.1-practice_slot\.bin/);
	await choose([sim("DeltaMM_0.0.1-practice_slot.bin")]);
	assert.equal(S.base?.mode, "usb", S.error);
	assert.match(text(), /DeltaMM 0\.0\.1-practice from practice\/firmware \(pre-release\), SHA-256 verified/);
	assert.equal(S.plan, null, "waits for the AnyTone file");
	await click(/simulated AnyTone/);
	assert.equal(S.plan.kind, "usb", S.error);
	assert.equal(S.plan.boot, "filled");
	await click(/^Continue$/);
	assert.equal(S.step, "app");
	assert.match(text(), /DeltaMM's own loader, if you install it, sits above the radio's boot loader and never touches it/);

	await click(/^Connect$/);
	assert.equal(S.appInfo.version, "0.0.0-practice", S.error);
	await click(/Restart into the loader/);
	assert.equal(S.step, "loader");
	assert.match(text(), /Select the radio again/);
	assert.match(text(), /DeltaMM-loader/);
	await until(() => radio.state === "loader", "loader mode");
	await new Promise((r) => setTimeout(r, 1200));
	assert.equal(S.loaderInfo, null, "the loader is a new device: the page does not open it unasked");
	await click(/Select the radio in loader mode/);
	assert.equal(S.loaderInfo?.a.version, "0.0.0-practice", S.error);
	assert.match(text(), /Try it first/);
	assert.equal(S.usbManual, true, "a trial is the default");
	await click(/Upload and start/);
	assert.equal(S.step, "trial", S.error ?? S.usbError);
	assert.equal(S.usbResult.manual, true);
	// DeltaMM's port was allowed before: found again without asking.
	await until(() => S.appInfo, "DeltaMM after the update");
	assert.equal(S.appInfo.version, "0.0.1-practice");
	assert.deepEqual([S.appInfo.loader.trial, S.appInfo.loader.manual, S.appInfo.loader.attempts], [true, true, 1]);
	assert.match(text(), /after 3 starts without Keep it the loader brings the previous image back by itself/);

	// A start counts.
	await click(/switch the radio off and on/);
	assert.equal(S.appInfo, null);
	await until(() => S.appInfo, "DeltaMM after the power cycle");
	assert.equal(S.appInfo.loader.attempts, 2);
	await click(/^Keep it$/);
	assert.equal(S.step, "done", S.error);
	assert.equal(S.usbOutcome, "kept");
	assert.match(text(), /installed and kept/);
	assert.equal(radio.loader.record.a.state, 1);
	assert.equal(radio.loader.record.a.crc, crc32(S.plan.image));

	// Again, with the cable pulled during the upload, kept automatically, then Go back.
	await click(/Start over/);
	assert.equal(S.step, "choose");
	pick("choice", "usb");
	await click(/Use the practice file$/);
	assert.equal(S.plan?.kind, "usb", S.error);
	await click(/^Continue$/);
	await click(/^Connect$/);
	assert.equal(S.appInfo.loader.previousKept, true);
	radio.cutAfterWrites = radio.loaderWrites + 30;
	await click(/Restart into the loader/);
	await until(() => S.loaderInfo, "the loader, found again without asking");
	pick("usb-mode");
	all().filter((e) => e.attrs.name === "usb-mode")[1].fire("change");
	assert.equal(S.usbManual, false);
	await click(/Upload and start/);
	assert.match(S.usbError ?? "", /lost/);
	assert.equal(S.step, "loader");
	assert.match(text(), /the part that already arrived is checked and kept/);
	await until(() => S.loaderInfo, "the loader after the pulled cable");
	const writes = radio.loaderWrites;
	await click(/Upload and start/);
	assert.equal(S.step, "trial", S.error ?? S.usbError);
	assert.ok(S.usbResult.report.skippedChunks >= 29, `kept ${S.usbResult.report.skippedChunks} chunks`);
	assert.equal(radio.loaderWrites - writes, S.usbResult.report.writtenChunks);
	await until(() => S.appInfo, "DeltaMM after the second update");
	assert.equal(S.appInfo.loader.manual, false);
	assert.match(text(), /keeps itself once it has run for 60 seconds/);
	await click(/^Go back$/);
	await until(() => S.appInfo, "DeltaMM after going back");
	assert.ok(radio.events.includes("loader: swap: rollback"));
	assert.match(text(), /Back to DeltaMM 0\.0\.1-practice/);
	await click(/^Finish$/);
	assert.equal(S.usbOutcome, "back");

	// The visitor's own slot image, which crashes at every start: the loader brings the previous one back.
	await click(/Start over/);
	pick("choice", "usb");
	advanced();
	pick("usb-source", "own");
	const input = all().find((e) => e.tagName === "INPUT" && e.attrs.type === "file");
	input.files = [new File([makeSimSlotImage({ version: "0.0.2-crash", seed: 9 })], "deltamm_loader_slot.bin")];
	input.fire("change");
	await idle();
	assert.equal(S.plan?.kind, "usb", S.error);
	assert.equal(S.plan.version, "0.0.2-crash");
	await click(/^Continue$/);
	await click(/^Connect$/);
	await click(/Restart into the loader/);
	await until(() => S.loaderInfo, "the loader");
	await click(/Upload and start/);
	await until(() => S.appInfo, "DeltaMM after the crashing update");
	assert.equal(S.appInfo.version, "0.0.1-practice");
	assert.match(text(), /not 0\.0\.2-crash.*used its starts without being confirmed/);
	await click(/^Finish$/);
	assert.equal(S.usbOutcome, "fallback");

	// A plain image is refused for the update over USB.
	await click(/Start over/);
	pick("choice", "usb");
	advanced();
	pick("usb-source", "own");
	const own = all().find((e) => e.tagName === "INPUT" && e.attrs.type === "file");
	own.files = [new File([makeSimImage({ size: 200 * 1024, slotAt: 0x10000 })], "deltamm.bin")];
	own.fire("change");
	await idle();
	assert.match(S.error, /not an image for DeltaMM's loader slot/);
	assert.equal(S.plan, null);

	// The first install with the loader, through update mode.
	pick("choice", "loader-release");
	// The three files, in two picks; a file that matches nothing is refused with the hint for own builds.
	await choose([new File([new Uint8Array(4096)], "dmm_stub.bin")]);
	assert.match(S.error, /does not match any DeltaMM file.*My own build with the loader/);
	await choose([sim("DeltaMM_0.0.1-practice_stub.bin"), sim("DeltaMM_0.0.1-practice_slot.bin")]);
	assert.equal(S.plan, null, S.error);
	assert.match(text(), /Still needed: DeltaMM_0\.0\.1-practice_loader\.bin/);
	assert.match(text(), /the loader's stub ✓ chosen/);
	await choose([sim("DeltaMM_0.0.1-practice.bin")]);
	assert.match(S.error, /plain image .*not one of the loader's three files/);
	await choose([sim("DeltaMM_0.0.1-practice_loader.bin")]);
	assert.equal(S.plan?.kind, "loader-install", S.error);
	assert.equal(S.base.verified, "DeltaMM 0.0.1-practice from practice/firmware (pre-release), SHA-256 verified (all three files)");
	assert.equal(S.plan.image.length, 987136);
	await click(/^Continue$/);
	assert.equal(S.step, "connect");
	await click(/switch on in update mode/);
	await click(/^Connect$/);
	await click(/^Install /);
	assert.equal(S.step, "done", S.installError ?? S.error);
	assert.match(text(), /adopts it as confirmed/);
	await until(() => radio.state === "normal", "the radio running again");
	assert.equal(radio.firmware, "loader");
	assert.equal(radio.loader.record.a.state, 1, "adopted");
	assert.equal(radio.runningVersion, "0.0.1-practice");
	assert.deepEqual(fetched, [], "the practice mode does not use the network");
});
