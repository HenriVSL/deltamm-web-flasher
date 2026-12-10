// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// tools/check_image.mjs on synthetic images written to a temporary folder.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "../static/js/bytes.js";
import { fillSlot, SLOT_MAGIC } from "../static/js/flasher/combiner.js";
import { makeLoaderInstallImage } from "../static/js/flasher/loader_images.js";
import { makeSimImage, makeSimLoaderImage, makeSimSlotImage, makeSimStub, pseudoRandom } from "../static/js/flasher/sim.js";

const TOOL = new URL("../tools/check_image.mjs", import.meta.url).pathname;

function folder(t) {
	const dir = mkdtempSync(join(tmpdir(), "dmm-check-"));
	t.after(() => rmSync(dir, { recursive: true }));
	return (name, bytes) => {
		const path = join(dir, name);
		writeFileSync(path, bytes);
		return path;
	};
}

const run = (...files) => spawnSync(process.execPath, [TOOL, ...files], { encoding: "utf8" });

test("a plain image: ok, with its SHA-256", async (t) => {
	const put = folder(t);
	const image = makeSimImage();
	const r = run(put("DeltaMM_1.2.3.bin", image));
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /ok {3}DeltaMM_1\.2\.3\.bin: plain image, \d+ bytes, boot slot empty at offset 0x40000/);
	assert.ok(r.stdout.includes(`${await sha256(image)}  DeltaMM_1.2.3.bin`));
	// Another name: still checked, with a note about the name the page recognises.
	const loose = run(put("deltamm.bin", image));
	assert.equal(loose.status, 0, loose.stderr);
	assert.match(loose.stderr, /rename it/);
});

test("plain image refusals", (t) => {
	const put = folder(t);
	const twice = makeSimImage();
	twice.set(twice.subarray(0x40000, 0x40010), 0x50000);
	const badVectors = makeSimImage();
	badVectors[3] = 0x10;
	const cases = [
		[makeSimImage({ slotAt: null }), /no boot slot/],
		[fillSlot(makeSimImage(), pseudoRandom(2048, 1)), /already holds.*DMM_STOCK_FIRMWARE/],
		[twice, /2 times/],
		[badVectors, /stack pointer/],
	];
	for (const [image, message] of cases) {
		const r = run(put("DeltaMM_9.bin", image));
		assert.equal(r.status, 1, String(message));
		assert.match(r.stderr, message);
	}
	assert.equal(run(join(tmpdir(), "no-such-file.bin")).status, 1);
	assert.equal(run().status, 2);
	assert.equal(run("--check").status, 2);
});

test("the loader set", async (t) => {
	const put = folder(t);
	const parts = { slot: makeSimSlotImage({ version: "3.0.0" }), stub: makeSimStub({ version: "3.0.0" }), loader: makeSimLoaderImage({ version: "3.0.0" }) };
	const paths = Object.fromEntries(Object.entries(parts).map(([k, b]) => [k, put(`DeltaMM_3.0.0_${k}.bin`, b)]));
	const plain = put("DeltaMM_3.0.0.bin", makeSimImage());
	let r = run(plain, paths.slot, paths.stub, paths.loader);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /ok {3}DeltaMM_3\.0\.0_slot\.bin: slot, \d+ bytes, version 3\.0\.0, boot slot empty/);
	assert.match(r.stdout, /ok {3}DeltaMM_3\.0\.0_stub\.bin: stub/);
	assert.match(r.stdout, /ok {3}loader set: first-install image 987136 bytes/);
	for (const [k, b] of Object.entries(parts)) assert.ok(r.stdout.includes(`${await sha256(b)}  DeltaMM_3.0.0_${k}.bin`), k);

	// Not all three.
	r = run(paths.slot, paths.stub);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /loader set: missing the loader/);
	// A filled slot image, a marked stub, a name that says another kind, two stubs, a first-install image.
	const markedStub = makeSimStub({ version: "3.0.0" });
	markedStub.set(SLOT_MAGIC, 0x400);
	// Each case in a folder of its own, since the names matter.
	const set = (put, over = {}) => ["slot", "stub", "loader"].map((k) => put(`DeltaMM_3.0.0_${k}.bin`, over[k] ?? parts[k]));
	const cases = [
		[(put) => set(put, { slot: fillSlot(parts.slot, pseudoRandom(2048, 1)) }), /already holds.*DMM_STOCK_FIRMWARE/],
		[(put) => set(put, { stub: markedStub }), /marker occurs in the stub/],
		[(put) => set(put, { loader: parts.stub }), /the name says the loader, the file is the stub/],
		[(put) => [...set(put), put("DeltaMM_3.0.0b_stub.bin", parts.stub)], /a second stub/],
		[(put) => [put("DeltaMM_3.0.0.bin", makeLoaderInstallImage(parts.stub, parts.slot, parts.loader))], /first-install image/],
		[(put) => [put("DeltaMM_3.0.0.bin", parts.slot)], /the name says a plain image, the file is the slot/],
		[(put) => set(put, { slot: makeSimSlotImage({ slotAt: null, version: "3.0.0" }) }), /no boot slot/],
	];
	for (const [files, message] of cases) {
		r = run(...files(folder(t)));
		assert.equal(r.status, 1, String(message));
		assert.match(r.stderr, message);
	}
});
