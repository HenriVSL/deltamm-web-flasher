// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// The backup over the programming protocol, against the simulated radio.

import test from "node:test";
import assert from "node:assert/strict";
import { sha256 } from "../static/js/bytes.js";
import { CpsClient, readBackup, makeBackupFile, loadBackupFile, checkBackup, backupFileName, D878UV2_PARTS } from "../static/js/flasher/backup.js";
import { openZip } from "../static/js/flasher/zip.js";
import { SimRadio } from "../static/js/flasher/sim.js";

async function takeBackup(radio) {
	const client = new CpsClient(radio.link());
	await client.enter();
	const identity = await client.identify();
	let last = 0;
	const backup = await readBackup(client, identity, { onProgress: (done, total) => (last = done / total) });
	await client.leave();
	return { backup, identity, last };
}

test("reads, checks and packs a backup", async () => {
	const radio = new SimRadio({ state: "normal" });
	const { backup, identity, last } = await takeBackup(radio);
	assert.deepEqual(identity, { model: "D878UV2", bands: 3, version: "V400" });
	assert.equal(last, 1);
	assert.ok(!radio.programMode, "left programming mode");
	assert.deepEqual(backup.problems, []);
	assert.ok(backup.verified);
	assert.equal(backup.serial, "SIM0000000000001");
	assert.equal(backup.radioId, (await sha256(new TextEncoder().encode("SIM0000000000001"))).slice(0, 12));
	const rows = D878UV2_PARTS.reduce((n, p) => n + (p.length / 16) * (p.readTwice ? 2 : 1), 0);
	assert.equal(radio.readRequests, rows);

	const file = await makeBackupFile(backup);
	assert.match(backupFileName(backup), /^D878UVII-backup-[0-9a-f]{12}-\d{8}-\d{6}\.zip$/);
	const zip = await openZip(file);
	const names = zip.entries.map((e) => e.name);
	assert.ok(names.every((n) => n.startsWith(`${backup.radioId}/`)));
	const manifest = JSON.parse(new TextDecoder().decode(await zip.read(zip.entries.find((e) => e.name.endsWith("manifest.json")))));
	assert.equal(manifest.model, "D878UV2");
	assert.equal(manifest.parts.length, 4);
	assert.equal(manifest.verified, true);

	const loaded = await loadBackupFile(new Blob([file]));
	assert.ok(loaded.verified);
	assert.equal(loaded.radioId, backup.radioId);
	for (const p of D878UV2_PARTS) assert.deepEqual(loaded.data.get(p.name), backup.data.get(p.name));
});

test("a damaged backup file is not verified", async () => {
	const { backup } = await takeBackup(new SimRadio({ state: "normal" }));
	// Different calibration bytes of the same length, hashes recomputed: the cross-check catches it.
	backup.data.set("calibration", backup.data.get("calibration").map((x) => x ^ 1));
	const forged = await makeBackupFile(backup);
	const loaded = await loadBackupFile(forged);
	assert.ok(!loaded.verified);
	assert.ok(loaded.problems.some((p) => /system-area disagrees with calibration/.test(p)));
	await assert.rejects(loadBackupFile(new Uint8Array(100)), /not a zip/);
});

test("checks: blank calibration, invalid markers, wrong model", () => {
	const data = new Map(D878UV2_PARTS.map((p) => [p.name, new Uint8Array(p.length).fill(0xff)]));
	const { problems } = checkBackup(data);
	assert.ok(problems.includes("calibration is blank"));
	assert.ok(problems.includes("calibration block is not marked valid"));
	assert.ok(problems.includes("radio-info does not name the model D878UV2"));
});

test("a radio that does not answer fails clearly", async () => {
	const radio = new SimRadio({ state: "update" });
	const client = new CpsClient(radio.link());
	await assert.rejects(client.enter(), /did not enter programming mode/);
});
