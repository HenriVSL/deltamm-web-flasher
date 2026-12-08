// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// What a read asks for, what a write sends, and the image file; then whole
// reads and writes against the practice radio, which takes writes under
// DeltaMM's writer rules.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as L from "../static/js/codeplug/layout.js";
import { CodeplugImage } from "../static/js/codeplug/image.js";
import { emptyImage, FakeRadio, sampleImage } from "../static/js/codeplug/fakeradio.js";
import { addEntry, decode, deleteEntry, encode } from "../static/js/codeplug/model.js";
import { entryRanges, mergeRanges, overlay, readCodeplug, writeCodeplug, writePlan } from "../static/js/codeplug/plan.js";
import { ProgrammingSession, TIMEOUT } from "../static/js/codeplug/protocol.js";

TIMEOUT.reply = 100;
TIMEOUT.write = 100;

test("only the codeplug's own rows are writable (DeltaMM's writer ranges)", () => {
	assert.equal(L.rowWritable(0x00800000), true);
	assert.equal(L.rowWritable(0x02500000), true);
	assert.equal(L.rowWritable(0x04800010), true);
	for (const a of [
		0x02f60000, // calibration
		0x02fa0000, // radio data
		0x00000000,
		0x02500000 + 0x20000, // second copy of a block pair
		0x02500000 + 0x1fff0, // the row with the copy markers
		0x04880000, // past the contact ID table
		0x00800008, // not a row
	]) assert.equal(L.rowWritable(a), false, a.toString(16));
});

test("ranges merge into rows", () => {
	assert.deepEqual(mergeRanges([[0x30, 4], [0x10, 0x10], [0x20, 0x10], [0x100, 1]]), [[0x10, 0x30], [0x100, 0x10]]);
});

test("a read asks for the in-use entries only, every range inside the codeplug", () => {
	const img = sampleImage();
	const ranges = entryRanges(img);
	const m = decode(img);
	// two channel rows (record and extension) of 0x40 per channel...
	for (const c of m.channels) {
		assert.ok(ranges.some(([a, n]) => a <= L.channelAddress(c.slot) && a + n >= L.channelAddress(c.slot) + 0x40));
		assert.ok(ranges.some(([a, n]) => a <= L.channelAddress(c.slot) + 0x2000 && a + n >= L.channelAddress(c.slot) + 0x2040));
	}
	// ...and nothing of an unused channel
	assert.ok(!ranges.some(([a, n]) => a <= L.channelAddress(100) && a + n > L.channelAddress(100)));
	const rows = ranges.reduce((n, [, len]) => n + len / 16, 0);
	assert.ok(rows < 400, `${rows} rows`);
});

test("the image file keeps every row and the metadata", () => {
	const img = sampleImage();
	img.meta = { model: "D878UV2", version: "V100" };
	const back = CodeplugImage.parse(img.serialize());
	assert.deepEqual(back.meta, img.meta);
	assert.deepEqual(back.addresses(), img.addresses());
	for (const a of img.addresses()) assert.deepEqual(back.rows.get(a), img.rows.get(a));
	assert.throws(() => CodeplugImage.parse(new Uint8Array(32)), /not a D878UVII/);
	const cut = img.serialize().slice(0, 100);
	assert.throws(() => CodeplugImage.parse(cut), /cut short|damaged/);
});

test("a write plan holds only changed rows, rising, inside the ranges", () => {
	const img = sampleImage();
	const m = decode(img);
	m.channels[3].name = "Changed";
	addEntry(m, "contacts", { name: "New TG", number: 2442, type: 1 });
	deleteEntry(m, "zones", m.zones[0]);
	m.settings.autoRoam = true;
	const out = encode(m, img.clone());
	const rows = writePlan(out, img);
	assert.deepEqual(rows, [...rows].sort((a, b) => a - b));
	assert.ok(rows.every(L.rowWritable));
	for (const a of rows) {
		const was = img.rows.get(a), now = out.rows.get(a);
		assert.ok(!was || was.some((x, i) => x !== now[i]), `row ${a.toString(16)} unchanged`);
	}
	// the channel name row, a contact group, the contact tables, zone bitmap, settings
	assert.ok(rows.includes(L.channelAddress(3) + 0x20));
	assert.ok(rows.includes(L.ZONE_BITMAP));
	assert.ok(rows.includes(L.SETTINGS + 0xe0));
	assert.ok(rows.some((a) => a >= L.CONTACT_IDS));
	assert.ok(rows.length < 40, `${rows.length} rows`);
});

test("a plan never leaves the codeplug, even for a damaged image", () => {
	const img = sampleImage();
	const out = img.clone();
	out.create(0x02f60000, 16, 0);
	assert.throws(() => writePlan(out, img), /outside the codeplug/);
});

async function session(radio) {
	const s = new ProgrammingSession(radio.link);
	await s.enter();
	await s.identify();
	return s;
}

test("end to end: read, edit, write only the changes, read back", async () => {
	const radio = new FakeRadio();
	const before = radio.memory.clone();
	let s = await session(radio);
	const img = await readCodeplug(s);
	await s.leave();
	const m = decode(img);
	assert.equal(m.channels.length, 7);
	assert.deepEqual(m.zones.map((z) => z.name), ["Analog", "Digital"]);

	m.channels[0].name = "Simplex A";
	m.channels[0].rxTone = { ctcss: 1000 };
	const ch = addEntry(m, "channels", { name: "Added", rxHz: 145600000, txHz: 145000000 });
	m.zones[0].members.push(ch.slot);
	deleteEntry(m, "contacts", m.contacts.find((c) => c.name === "Friend"));
	const out = encode(m, img.clone());
	const rows = writePlan(out, img);

	s = await session(radio);
	await writeCodeplug(s, out, img, rows);
	assert.deepEqual(radio.writes, rows);
	assert.equal(radio.program, false); // END answered

	// Nothing else in the radio changed.
	for (const a of before.addresses()) {
		if (!rows.includes(a)) assert.deepEqual(radio.memory.rows.get(a), before.rows.get(a), a.toString(16));
	}
	s = await session(radio);
	const again = decode(await readCodeplug(s));
	await s.leave();
	assert.equal(again.channels[0].name, "Simplex A");
	assert.deepEqual(again.channels[0].rxTone, { ctcss: 1000 });
	assert.equal(again.channels.at(-1).name, "Added");
	assert.deepEqual(again.zones[0].members.at(-1), ch.slot);
	assert.ok(!again.contacts.some((c) => c.name === "Friend"));
});

test("a radio changed since it was read is not written", async () => {
	const radio = new FakeRadio();
	let s = await session(radio);
	const img = await readCodeplug(s);
	await s.leave();
	const m = decode(img);
	m.channels[0].name = "Mine";
	const out = encode(m, img.clone());
	const rows = writePlan(out, img);
	// someone changed that channel on the radio meanwhile
	const row = radio.memory.rows.get(rows[0]);
	row[0] ^= 0xff;
	s = await session(radio);
	await assert.rejects(() => writeCodeplug(s, out, img, rows), /not what was read/);
	assert.deepEqual(radio.writes, []);
});

test("a refused write stops the write", async () => {
	const radio = new FakeRadio();
	let s = await session(radio);
	const img = await readCodeplug(s);
	await s.leave();
	const m = decode(img);
	m.channels[0].name = "Mine";
	const out = encode(m, img.clone());
	radio.faults.refuseWrites = true;
	s = await session(radio);
	await assert.rejects(() => writeCodeplug(s, out, img, writePlan(out, img)), /refused/);
	// No "END" after a write that did not complete: DeltaMM would store the half-written block.
	const before = radio.link.written.length;
	await s.end();
	assert.equal(radio.link.written.length, before);
	assert.equal(s.active, false);
});

test("a stop between written rows sends no END", async () => {
	const radio = new FakeRadio();
	let s = await session(radio);
	const img = await readCodeplug(s);
	await s.end(); // reads only: END is sent
	assert.equal(new TextDecoder().decode(radio.link.written.at(-1)), "END");
	const m = decode(img);
	m.channels[0].name = "Mine";
	m.channels[1].name = "Yours";
	const out = encode(m, img.clone());
	const rows = writePlan(out, img);
	s = await session(radio);
	let writes = 0;
	const realWrite = s.writeRow.bind(s);
	s.writeRow = async (a, d) => {
		if (writes++ === 1) throw new Error("cable pulled");
		return realWrite(a, d);
	};
	await assert.rejects(() => writeCodeplug(s, out, img, rows), /cable pulled/);
	const before = radio.link.written.length;
	await s.end();
	assert.equal(radio.link.written.length, before);
});

test("an image file written to a radio: read first, laid over, stale contact entries cleared", async () => {
	// The radio holds the sample codeplug (four contacts) ...
	const radio = new FakeRadio();
	// ... the file another codeplug with one contact.
	const fileBase = emptyImage();
	const fm = decode(fileBase);
	addEntry(fm, "contacts", { name: "Only", number: 5, type: 1 });
	addEntry(fm, "channels", { name: "File channel", rxHz: 145500000, txHz: 145500000 });
	const file = encode(fm, fileBase);

	let s = await session(radio);
	const now = await readCodeplug(s);
	await s.leave();
	const merged = overlay(now, file);
	const out = encode(decode(merged), merged, { force: true });
	const rows = writePlan(out, now);
	s = await session(radio);
	await writeCodeplug(s, out, now, rows);

	s = await session(radio);
	const back = await readCodeplug(s);
	await s.leave();
	const m = decode(back);
	assert.deepEqual(m.contacts.map((c) => c.name), ["Only"]);
	assert.deepEqual(m.channels.map((c) => c.name), ["File channel"]);
	// every ID table entry after the one contact reads 0xFF, as far as the radio's old table went
	const ids = radio.memory.get(L.CONTACT_IDS + 8, 40);
	assert.ok(ids.every((b) => b === 0xff));
});

test("bad checksums on the way are read again; three in a row stop the read", async () => {
	const radio = new FakeRadio();
	radio.faults.corruptReads = 2;
	let s = await session(radio);
	const img = await readCodeplug(s);
	await s.leave();
	assert.equal(s.retries, 2);
	assert.deepEqual(decode(img).channels.map((c) => c.name), decode(sampleImage()).channels.map((c) => c.name));
	radio.faults.corruptReads = 3;
	s = await session(radio);
	await assert.rejects(() => readCodeplug(s), /bad checksum/);
});
