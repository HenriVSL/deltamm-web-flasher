// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// tools/import_firmware.mjs, run on a temporary copy of the site.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "../static/js/bytes.js";
import { fillSlot } from "../static/js/flasher/combiner.js";
import { SLOT_MAGIC } from "../static/js/flasher/combiner.js";
import { makeSimImage, makeSimLoaderImage, makeSimSlotImage, makeSimStub, pseudoRandom } from "../static/js/flasher/sim.js";

const TOOL = new URL("../tools/import_firmware.mjs", import.meta.url).pathname;

function site() {
	const root = mkdtempSync(join(tmpdir(), "dmm-import-"));
	mkdirSync(join(root, "data"));
	writeFileSync(join(root, "data", "releases.json"), JSON.stringify({ format: 1, model: "D878UV2", releases: [] }));
	return root;
}

function run(root, image, ...args) {
	const path = join(root, "in.bin");
	writeFileSync(path, image);
	return spawnSync(process.execPath, [TOOL, path, "--root", root, ...args], { encoding: "utf8" });
}

test("imports an image with an empty slot", async (t) => {
	const root = site();
	t.after(() => rmSync(root, { recursive: true }));
	const image = makeSimImage();
	const r = run(root, image, "--version", "1.2.3", "--notes", "Test", "--commit", "https://example.org/c/1", "--date", "2026-12-09");
	assert.equal(r.status, 0, r.stderr);
	const list = JSON.parse(readFileSync(join(root, "data", "releases.json"), "utf8"));
	assert.deepEqual(list.releases, [{ version: "1.2.3", date: "2026-12-09", file: "firmware/d878uv2/DeltaMM_1.2.3.bin", size: image.length, sha256: await sha256(image), notes: "Test", commit: "https://example.org/c/1" }]);
	assert.deepEqual(new Uint8Array(readFileSync(join(root, "firmware/d878uv2/DeltaMM_1.2.3.bin"))), image);
	const again = run(root, image, "--version", "1.2.3");
	assert.equal(again.status, 1);
	assert.match(again.stderr, /already listed/);
	assert.equal(run(root, makeSimImage({ seed: 3 }), "--version", "1.2.4").status, 0);
	assert.deepEqual(JSON.parse(readFileSync(join(root, "data", "releases.json"), "utf8")).releases.map((x) => x.version), ["1.2.4", "1.2.3"]);
});

test("refusals", async (t) => {
	const root = site();
	t.after(() => rmSync(root, { recursive: true }));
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
		const r = run(root, image, "--version", "9.9.9");
		assert.equal(r.status, 1);
		assert.match(r.stderr, message);
	}
	assert.match(run(root, makeSimImage(), "--version", "../x").stderr, /may only contain/);
	assert.match(run(root, makeSimImage(), "--version", "1", "--commit", "http://x").stderr, /https/);
	assert.equal(run(root, makeSimImage()).status, 2);
	assert.equal(JSON.parse(readFileSync(join(root, "data", "releases.json"), "utf8")).releases.length, 0);
	assert.ok(!existsSync(join(root, "firmware")));
});

test("--check validates without changing anything", async (t) => {
	const root = site();
	t.after(() => rmSync(root, { recursive: true }));
	const check = (...args) => spawnSync(process.execPath, [TOOL, "--check", "--root", root, ...args], { encoding: "utf8" });
	assert.equal(check().status, 0, "an empty list passes");
	assert.equal(run(root, makeSimImage(), "--version", "2.0.0").status, 0);
	const listBefore = readFileSync(join(root, "data", "releases.json"), "utf8");
	const published = join(root, "firmware/d878uv2/DeltaMM_2.0.0.bin");

	let r = check();
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /ok .*DeltaMM 2\.0\.0/);
	r = check(published);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /DeltaMM 2\.0\.0/);

	// An unlisted good file passes; a filled or broken one fails.
	const loose = join(root, "loose.bin");
	writeFileSync(loose, makeSimImage({ seed: 5 }));
	r = check(loose);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /not listed/);
	writeFileSync(loose, fillSlot(makeSimImage(), pseudoRandom(2048, 1)));
	r = check(loose);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /already holds/);
	assert.equal(check(join(root, "missing.bin")).status, 1);

	// A published file that no longer matches its entry fails.
	const changed = makeSimImage();
	changed[100] ^= 1;
	writeFileSync(published, changed);
	r = check();
	assert.equal(r.status, 1);
	assert.match(r.stderr, /SHA-256 .* differs/);
	assert.equal(readFileSync(join(root, "data", "releases.json"), "utf8"), listBefore, "the list is unchanged");
});

function loaderFiles(root, { slot = makeSimSlotImage({ version: "3.0.0" }), stub = makeSimStub({ version: "3.0.0" }), loader = makeSimLoaderImage({ version: "3.0.0" }) } = {}) {
	const paths = { slot: join(root, "slot.bin"), stub: join(root, "stub.bin"), loader: join(root, "loader.bin") };
	writeFileSync(paths.slot, slot);
	writeFileSync(paths.stub, stub);
	writeFileSync(paths.loader, loader);
	return { paths, args: ["--slot", paths.slot, "--stub", paths.stub, "--loader", paths.loader], slot, stub, loader };
}

test("imports a release with its loader files (format 2), reading a format-1 list", async (t) => {
	const root = site(); // a format-1 list
	t.after(() => rmSync(root, { recursive: true }));
	assert.equal(run(root, makeSimImage({ seed: 2 }), "--version", "2.9.0").status, 0);
	const files = loaderFiles(root);
	const image = makeSimImage();
	const r = run(root, image, "--version", "3.0.0", "--date", "2026-12-09", ...files.args);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /slot: firmware\/d878uv2\/DeltaMM_3\.0\.0_slot\.bin/);
	const list = JSON.parse(readFileSync(join(root, "data", "releases.json"), "utf8"));
	assert.equal(list.format, 2);
	assert.deepEqual(list.releases[0].loader, {
		slot: { file: "firmware/d878uv2/DeltaMM_3.0.0_slot.bin", size: files.slot.length, sha256: await sha256(files.slot) },
		stub: { file: "firmware/d878uv2/DeltaMM_3.0.0_stub.bin", size: files.stub.length, sha256: await sha256(files.stub) },
		loader: { file: "firmware/d878uv2/DeltaMM_3.0.0_loader.bin", size: files.loader.length, sha256: await sha256(files.loader) },
	});
	assert.equal(list.releases[1].loader, undefined, "the older release has none");
	for (const part of ["slot", "stub", "loader"]) {
		assert.deepEqual(new Uint8Array(readFileSync(join(root, `firmware/d878uv2/DeltaMM_3.0.0_${part}.bin`))), files[part]);
	}
	const check = spawnSync(process.execPath, [TOOL, "--check", "--root", root], { encoding: "utf8" });
	assert.equal(check.status, 0, check.stderr);
	assert.match(check.stdout, /ok .*slot file of DeltaMM 3\.0\.0/);
	assert.match(check.stdout, /ok .*loader file of DeltaMM 3\.0\.0/);
	// A changed loader file fails the check.
	const changed = files.loader.slice();
	changed[500] ^= 1;
	writeFileSync(join(root, "firmware/d878uv2/DeltaMM_3.0.0_loader.bin"), changed);
	const bad = spawnSync(process.execPath, [TOOL, "--check", "--root", root], { encoding: "utf8" });
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /FAIL .*loader file of DeltaMM 3\.0\.0.*SHA-256/);
	// Loose files are checked as what their info block says.
	const loose = spawnSync(process.execPath, [TOOL, "--check", "--root", root, files.paths.slot, files.paths.stub], { encoding: "utf8" });
	assert.equal(loose.status, 0, loose.stderr);
	assert.match(loose.stdout, /a slot image, not listed/);
	assert.match(loose.stdout, /a stub image, not listed/);
});

test("loader files: refusals", (t) => {
	const root = site();
	t.after(() => rmSync(root, { recursive: true }));
	const filledSlot = fillSlot(makeSimSlotImage({ version: "3.0.0" }), pseudoRandom(2048, 1));
	const markedStub = makeSimStub();
	markedStub.set(SLOT_MAGIC, 0x400);
	const markedLoader = makeSimLoaderImage();
	markedLoader.set(SLOT_MAGIC, 0x800);
	const cases = [
		[{ slot: filledSlot }, /--slot .*already holds.*DMM_STOCK_FIRMWARE/],
		[{ slot: makeSimSlotImage({ slotAt: null }) }, /--slot .*no boot slot/],
		[{ slot: makeSimImage() }, /--slot .*no image info block/],
		[{ stub: markedStub }, /--stub .*marker occurs in the stub/],
		[{ loader: markedLoader }, /--loader .*marker occurs in the loader/],
		[{ stub: makeSimLoaderImage() }, /--stub .*another kind/],
	];
	for (const [parts, message] of cases) {
		const r = run(root, makeSimImage(), "--version", "3.0.0", ...loaderFiles(root, parts).args);
		assert.equal(r.status, 1, String(message));
		assert.match(r.stderr, message);
	}
	const some = loaderFiles(root);
	assert.match(run(root, makeSimImage(), "--version", "3.0.0", "--slot", some.paths.slot).stderr, /go together/);
	// A slot image or a stub is no plain image.
	assert.match(run(root, makeSimSlotImage(), "--version", "3.0.0").stderr, /linked for 0x08005000/);
	assert.match(run(root, makeSimStub(), "--version", "3.0.0").stderr, /not a plain image|no boot slot/);
	assert.equal(JSON.parse(readFileSync(join(root, "data", "releases.json"), "utf8")).releases.length, 0);
	assert.ok(!existsSync(join(root, "firmware")));
});

test("find_image prints the image path in a build folder", (t) => {
	const findTool = new URL("../tools/find_image.mjs", import.meta.url).pathname;
	const dir = mkdtempSync(join(tmpdir(), "dmm-build-"));
	t.after(() => rmSync(dir, { recursive: true }));
	const find = (...args) => spawnSync(process.execPath, [findTool, ...args], { encoding: "utf8" });
	let r = find(dir);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /No boards\/anytone_d878uv2\/deltamm\.bin/);
	mkdirSync(join(dir, "boards", "anytone_d878uv2"), { recursive: true });
	writeFileSync(join(dir, "boards", "anytone_d878uv2", "deltamm.bin"), makeSimImage());
	r = find(dir);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout.trim(), join(dir, "boards", "anytone_d878uv2", "deltamm.bin"));
	assert.equal(find(join(dir, "nope")).status, 1);
	assert.equal(find().status, 2);
});
