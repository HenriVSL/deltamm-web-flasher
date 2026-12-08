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
import { makeSimImage, pseudoRandom } from "../static/js/flasher/sim.js";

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
