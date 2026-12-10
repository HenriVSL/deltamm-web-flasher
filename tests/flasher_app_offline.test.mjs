// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// The practice mode with GitHub unreachable (flash/#sim=offline): the page
// says so, offers no release (Install and Update DeltaMM need the list), and
// only the advanced own-build paths; an own build still installs.

import test from "node:test";
import assert from "node:assert/strict";
import { makeSimImage } from "../static/js/flasher/sim.js";
import { setupPage } from "./flasher_page.mjs";

const { all, idle, text, pick, click, advanced, choose, fetched } = setupPage("#sim=offline");

test("practice mode: GitHub unreachable", async () => {
	await import("../static/js/flasher/app.js");
	await idle();
	const S = globalThis.flasherState;
	S.advanced = false;
	await click(/^Continue$/);
	pick("backup-kind", "quick");
	await click(/Connect and back up/);
	await click(/^Continue$/);
	assert.equal(S.step, "choose");
	assert.match(S.releasesError, /practice\/firmware: GitHub could not be reached/);
	assert.match(text(), /The DeltaMM releases on GitHub could not be listed/);
	const choice = (value) => all().find((e) => e.tagName === "INPUT" && e.attrs.name === "choice" && e.value === value);
	assert.ok(!choice("release").disabled, "Install DeltaMM works with a file the visitor has");
	assert.ok(!choice("usb").disabled, "Update DeltaMM works with a file the visitor has");
	assert.match(text(), /You can still install a DeltaMM image you already have/);
	assert.ok(!choice("factory").disabled);
	await click(/Ask GitHub again/);
	assert.match(text(), /could not be listed/);

	advanced();
	assert.ok(!choice("usb").disabled, "with the advanced options: an own build over USB");
	pick("choice", "own");
	await choose([new File([makeSimImage({ seed: 77 })], "deltamm.bin")]);
	assert.equal(S.base?.verified, undefined);
	assert.equal(S.base?.slot.state, "empty", S.error);
	await click(/simulated AnyTone/);
	assert.equal(S.plan?.boot, "filled", S.error);
	pick("choice", "usb");
	assert.ok(all().some((e) => e.attrs.name === "usb-source" && e.value === "own" && e.checked), "own build chosen for the update");
	assert.deepEqual(fetched, []);
});
