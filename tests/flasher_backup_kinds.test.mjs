// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// The two backup kinds (calibration and complete, with the codeplug) against
// the simulated radio: what is read, the zip, the manifest, loading it back.

import test from "node:test";
import assert from "node:assert/strict";
import { ascii, equal, sha256 } from "../static/js/bytes.js";
import {
	CpsClient, readBackupOfKind, makeBackupFile, loadBackupFile, checkBackup, backupFileNameOfKind,
	D878UV2_PARTS, QUICK_PARTS, CODEPLUG_FILE,
} from "../static/js/flasher/backup.js";
import { openZip, writeZip } from "../static/js/flasher/zip.js";
import { SimRadio } from "../static/js/flasher/sim.js";
import { CodeplugImage } from "../static/js/codeplug/image.js";
import { decode } from "../static/js/codeplug/model.js";
import { sampleImage } from "../static/js/codeplug/fakeradio.js";

const count = (link, text) => link.written.filter((w) => equal(w, ascii(text))).length;

async function takeBackup(radio, kind) {
	const link = radio.link();
	const client = new CpsClient(link);
	await client.enter();
	const identity = await client.identify();
	const seen = [];
	let codeplugDone = 0;
	const backup = await readBackupOfKind(client, identity, { kind, onPart: (name) => seen.push(name), onCodeplugProgress: (done, total) => (codeplugDone = done / total) });
	await client.leave();
	return { backup, link, seen, codeplugDone };
}

async function unpack(file) {
	const zip = await openZip(file);
	const files = new Map();
	for (const e of zip.entries) files.set(e.name, await zip.read(e));
	const manifestName = [...files.keys()].find((n) => n.endsWith("/manifest.json"));
	return { files, folder: manifestName.slice(0, -"manifest.json".length), manifest: JSON.parse(new TextDecoder().decode(files.get(manifestName))) };
}

test("calibration backup: three parts, marked quick like dmm-radio's", async () => {
	const radio = new SimRadio({ state: "normal" });
	const { backup, link, seen } = await takeBackup(radio, "quick");
	assert.deepEqual(seen, ["radio-info", "calibration", "calibration-markers"]);
	assert.equal(radio.readRequests, QUICK_PARTS.reduce((n, p) => n + (p.length / 16) * 2, 0), "only the quick parts, twice each");
	assert.equal(count(link, "PROGRAM"), 1);
	assert.equal(count(link, "END"), 1);
	assert.ok(!radio.programMode);
	assert.equal(backup.kind, "quick");
	assert.equal(backup.complete, false);
	assert.equal(backup.codeplug, null);
	assert.deepEqual(backup.problems, []);
	assert.ok(backup.verified);
	assert.deepEqual([...backup.data.keys()], ["radio-info", "calibration", "calibration-markers"]);

	const file = await makeBackupFile(backup);
	assert.match(backupFileNameOfKind(backup), /^D878UVII-calibration-backup-[0-9a-f]{12}-\d{8}-\d{6}\.zip$/);
	const { files, folder, manifest } = await unpack(file);
	assert.match(folder, new RegExp(`^${backup.radioId}/\\d{8}-\\d{6}/$`));
	assert.deepEqual([...files.keys()].map((n) => n.slice(folder.length)).sort(), ["calibration-markers.bin", "calibration.bin", "manifest.json", "radio-info.bin"]);
	assert.equal(manifest.complete, false);
	assert.equal(manifest.verified, true);
	assert.equal(manifest.kind, "quick");
	assert.ok(!("codeplug" in manifest));
	assert.deepEqual(manifest.parts.map((p) => p.name), ["radio-info", "calibration", "calibration-markers"]);
	for (const p of manifest.parts) assert.equal(p.sha256, await sha256(files.get(folder + p.file)));
	// dmm-radio verify on it: checks without the system area.
	assert.deepEqual(checkBackup(backup.data, { complete: false }).problems.filter((p) => !/system-area/.test(p)), []);

	const loaded = await loadBackupFile(new Blob([file]));
	assert.ok(loaded.verified, loaded.problems.join("; "));
	assert.equal(loaded.kind, "quick");
	assert.equal(loaded.complete, false);
	assert.equal(loaded.codeplug, null);
	for (const p of QUICK_PARTS) assert.deepEqual(loaded.data.get(p.name), backup.data.get(p.name));
});

test("a zipped dmm-radio quick backup folder loads (no kind field)", async () => {
	const { backup } = await takeBackup(new SimRadio({ state: "normal" }), "quick");
	const { files, folder, manifest } = await unpack(await makeBackupFile(backup));
	delete manifest.kind;
	manifest.tool = "dmm-radio";
	const entries = [...files].map(([name, data]) => ({ name, data: name.endsWith("manifest.json") ? JSON.stringify(manifest) : data }));
	const loaded = await loadBackupFile(writeZip(entries));
	assert.ok(loaded.verified, loaded.problems.join("; "));
	assert.equal(loaded.kind, "quick");
	assert.equal(loaded.complete, false);
	assert.ok(folder);
});

test("complete backup: every part and the codeplug in one program mode", async () => {
	const radio = new SimRadio({ state: "normal" });
	const { backup, link, seen, codeplugDone } = await takeBackup(radio, "complete");
	assert.deepEqual(seen, [...D878UV2_PARTS.map((p) => p.name), "codeplug"]);
	assert.equal(count(link, "PROGRAM"), 1, "one program mode for the parts and the codeplug");
	assert.equal(count(link, "END"), 1);
	assert.ok(!radio.programMode);
	assert.equal(codeplugDone, 1);
	assert.equal(backup.kind, "complete");
	assert.equal(backup.complete, true);
	assert.deepEqual(backup.problems, []);
	assert.deepEqual(backup.warnings, []);
	assert.ok(backup.verified);
	const cp = backup.codeplug;
	assert.ok(cp);
	// Every row read is the radio's.
	for (const a of cp.image.addresses()) assert.deepEqual(cp.image.rows.get(a), radio.codeplug.rows.get(a) ?? new Uint8Array(16).fill(0xff));
	assert.equal(cp.image.meta.model, "D878UV2");
	assert.equal(cp.image.meta.version, "V400");

	const file = await makeBackupFile(backup);
	assert.match(backupFileNameOfKind(backup), /^D878UVII-complete-backup-[0-9a-f]{12}-\d{8}-\d{6}\.zip$/);
	const { files, folder, manifest } = await unpack(file);
	assert.deepEqual([...files.keys()].map((n) => n.slice(folder.length)).sort(),
		["calibration-markers.bin", "calibration.bin", CODEPLUG_FILE, "manifest.json", "radio-info.bin", "system-area.bin"]);
	assert.equal(manifest.complete, true);
	assert.equal(manifest.verified, true);
	assert.equal(manifest.kind, "complete");
	assert.equal(manifest.parts.length, 4, "the codeplug is not one of dmm-radio's parts");
	assert.equal(manifest.codeplug.file, CODEPLUG_FILE);
	assert.equal(manifest.codeplug.rows, cp.rows);
	const bytes = files.get(folder + CODEPLUG_FILE);
	assert.equal(manifest.codeplug.sha256, await sha256(bytes));
	assert.equal(manifest.codeplug.length, bytes.length);

	// The editor's image file: opens with CodeplugImage and decodes to the practice codeplug.
	const img = CodeplugImage.parse(bytes);
	assert.equal(img.rows.size, cp.rows);
	assert.equal(img.meta.model, "D878UV2");
	const m = decode(img), want = decode(sampleImage());
	assert.deepEqual(m.channels.map((c) => c.name), want.channels.map((c) => c.name));
	assert.deepEqual(m.zones.map((z) => z.name), want.zones.map((z) => z.name));
	assert.deepEqual(m.contacts.map((c) => [c.name, c.number]), want.contacts.map((c) => [c.name, c.number]));

	const loaded = await loadBackupFile(new Blob([file]));
	assert.ok(loaded.verified, loaded.problems.join("; "));
	assert.equal(loaded.kind, "complete");
	assert.equal(loaded.complete, true);
	assert.equal(loaded.codeplug.sha256, cp.sha256);
	assert.deepEqual(loaded.codeplug.image.addresses(), cp.image.addresses());
	for (const p of D878UV2_PARTS) assert.deepEqual(loaded.data.get(p.name), backup.data.get(p.name));
});

test("a damaged codeplug in a backup file is a problem", async () => {
	const { backup } = await takeBackup(new SimRadio({ state: "normal" }), "complete");
	const { files, folder } = await unpack(await makeBackupFile(backup));
	const bytes = files.get(folder + CODEPLUG_FILE);
	bytes[bytes.length - 1] ^= 1;
	const loaded = await loadBackupFile(writeZip([...files].map(([name, data]) => ({ name, data }))));
	assert.ok(!loaded.verified);
	assert.ok(loaded.problems.includes("codeplug does not match its recorded hash"));
	assert.equal(loaded.codeplug, null);
});

test("an older backup file without a kind still loads as before", async () => {
	const { backup } = await takeBackup(new SimRadio({ state: "normal" }), "complete");
	delete backup.kind;
	const { manifest } = await unpack(await makeBackupFile(backup));
	assert.ok(!("kind" in manifest) && !("codeplug" in manifest), "readBackup()-style backups pack as before");
	const loaded = await loadBackupFile(await makeBackupFile(backup));
	assert.ok(loaded.verified);
	assert.equal(loaded.kind, "complete");
	assert.equal(loaded.codeplug, null);
});
