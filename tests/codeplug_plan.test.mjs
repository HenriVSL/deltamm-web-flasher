// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// What a read asks for, what a write sends, and the image file; then whole
// reads and writes against the practice radio, which takes writes under
// DeltaMM's writer rules and rewrites written blocks either as DeltaMM does
// (keeps the rows not written) or as the factory firmware does (erases them).

import { test } from "node:test";
import assert from "node:assert/strict";
import * as L from "../static/js/codeplug/layout.js";
import { CodeplugImage } from "../static/js/codeplug/image.js";
import { emptyImage, FakeRadio, sampleImage } from "../static/js/codeplug/fakeradio.js";
import { addEntry, decode, deleteEntry, encode } from "../static/js/codeplug/model.js";
import {
	BLOCK_ROWS, blockRows, blockWriteList, entryRanges, mergeRanges, overlay, readCodeplug, touchedBlocks, writeCodeplug, writePlan,
	writeSummary,
} from "../static/js/codeplug/plan.js";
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

const FF = new Uint8Array(16).fill(0xff);
/// What the radio answers for a row: unheld rows read as 0xFF.
const radioRow = (radio, a) => radio.memory.rows.get(a) ?? FF;
const MARKER_ROW = L.BLOCK_BYTES - L.ROW;

/// The sample radio, plus data in the channel block that the editor never
/// reads (a channel slot its bitmap marks unused: stale data, as a real
/// radio has after deletions).
function radioWithStaleRows(blockRewrite) {
	const memory = sampleImage();
	memory.create(L.channelAddress(100), L.CHANNEL_BYTES, 0x5a);
	return new FakeRadio({ memory, blockRewrite, version: blockRewrite === "factory" ? "V101" : "V100" });
}

async function readAndRename(radio) {
	const s = await session(radio);
	const img = await readCodeplug(s);
	await s.leave();
	const m = decode(img);
	m.channels[0].name = "Renamed";
	const out = encode(m, img.clone());
	return { img, out, rows: writePlan(out, img) };
}

test("the factory emulation loses the rest of the block to a write of the changed rows only (as on the real radio)", async () => {
	const radio = radioWithStaleRows("factory");
	const before = radio.memory.clone();
	const { out, rows } = await readAndRename(radio);
	assert.deepEqual(rows, [L.channelAddress(0) + 0x20]); // the name row, as on the radio
	// The previous plan: the changed rows, then END.
	const s = await session(radio);
	for (const a of rows) await s.writeRow(a, out.get(a, 16));
	s.writesComplete = true;
	assert.equal(await s.leave({ strict: true }), true);
	assert.deepEqual(radioRow(radio, rows[0]), out.get(rows[0], 16));
	const block = touchedBlocks(rows)[0];
	const lost = before.addresses().filter((a) => a - (a % L.BLOCK_BYTES) === block && a !== rows[0]);
	assert.ok(lost.length > 50, `${lost.length} rows`);
	for (const a of lost) assert.deepEqual(radioRow(radio, a), FF, a.toString(16));
	// Blocks not written to are untouched.
	for (const a of before.addresses()) if (a - (a % L.BLOCK_BYTES) !== block) assert.deepEqual(radioRow(radio, a), before.rows.get(a));
});

for (const blockRewrite of ["deltamm", "factory"]) {
	test(`end to end (${blockRewrite}): read, edit, write, read back; every other row stays`, async () => {
		const radio = radioWithStaleRows(blockRewrite);
		const before = radio.memory.clone();
		let s = await session(radio);
		const img = await readCodeplug(s);
		await s.leave();
		const m = decode(img);
		assert.equal(m.channels.length, 7);
		assert.deepEqual(m.zones.map((z) => z.name), ["Analog", "Digital"]);
		assert.ok(!img.has(L.channelAddress(100), 16)); // the stale rows were not read

		m.channels[0].name = "Simplex A";
		m.channels[0].rxTone = { ctcss: 1000 };
		const ch = addEntry(m, "channels", { name: "Added", rxHz: 145600000, txHz: 145000000 });
		m.zones[0].members.push(ch.slot);
		deleteEntry(m, "contacts", m.contacts.find((c) => c.name === "Friend"));
		const out = encode(m, img.clone());
		const rows = writePlan(out, img);
		const blocks = touchedBlocks(rows);
		const plan = writeSummary(out, img, rows);
		assert.deepEqual(plan.blocks, blocks);
		assert.equal(plan.blockReads, blocks.length * BLOCK_ROWS);

		s = await session(radio);
		const readsBefore = radio.reads;
		const phases = [];
		const done = await writeCodeplug(s, out, img, rows, { onProgress: (d, t, p) => phases.at(-1) !== p && phases.push(p) });
		assert.deepEqual(phases, ["blocks", "write"]);
		assert.equal(radio.reads - readsBefore, blocks.length * BLOCK_ROWS); // each row of the blocks read once
		assert.equal(radio.program, false); // END answered
		assert.deepEqual(radio.writes, done.written);
		assert.deepEqual(done.blocks, blocks);

		// The write list: rising, inside the ranges, never a marker row, only the touched blocks, every changed row.
		const written = radio.writes;
		assert.deepEqual(written, [...new Set(written)].sort((a, b) => a - b));
		assert.ok(written.every(L.rowWritable));
		assert.ok(written.every((a) => a % L.BLOCK_BYTES !== MARKER_ROW));
		assert.ok(written.every((a) => blocks.includes(a - (a % L.BLOCK_BYTES))));
		for (const a of rows) {
			if (!out.rows.get(a).every((x) => x === 0xff)) assert.ok(written.includes(a), a.toString(16));
		}
		assert.ok(written.includes(L.channelAddress(100))); // the stale row is sent again
		assert.ok(written.length > rows.length);
		assert.ok(plan.known <= written.length && plan.known >= rows.length);

		// Every row is as before but the edited ones, which are as edited.
		const changed = new Set(rows);
		for (const a of new Set([...before.addresses(), ...out.addresses()])) {
			const want = changed.has(a) ? out.rows.get(a) : (before.rows.get(a) ?? FF);
			assert.deepEqual(radioRow(radio, a), want, a.toString(16));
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
}

test("the write list: the edited image's rows, else the radio's, erased rows left out unless the edit erases them", () => {
	const block = L.CHANNELS;
	const radio = new Map(blockRows(block).map((a) => [a, FF]));
	assert.equal(radio.size, BLOCK_ROWS);
	assert.ok(!radio.has(block + MARKER_ROW));
	const row = (b) => new Uint8Array(16).fill(b);
	radio.set(block + 0x10, row(1)); // only the radio holds it
	radio.set(block + 0x20, row(2)); // the image changes it
	radio.set(block + 0x30, row(3)); // the image erases it
	const image = new CodeplugImage();
	image.putRow(block + 0x20, row(9));
	image.putRow(block + 0x30, FF);
	image.putRow(block + 0x40, FF); // erased in both
	image.putRow(block + 0x1ffe0, row(4)); // the last writable row
	const list = blockWriteList(image, radio, [block]);
	assert.deepEqual(list.map(([a]) => a - block), [0x10, 0x20, 0x30, 0x1ffe0]);
	assert.deepEqual(list.map(([, d]) => d[0]), [1, 9, 0xff, 4]);
	// a block not read whole is refused
	radio.delete(block + 0x100);
	assert.throws(() => blockWriteList(image, radio, [block]), /not read/);
	// every block's rows: writable, rising, the marker row left out
	for (const b of [L.CHANNELS, L.SETTINGS - (L.SETTINGS % L.BLOCK_BYTES), L.CONTACT_IDS]) {
		const r = blockRows(b);
		assert.equal(r.length, BLOCK_ROWS);
		assert.equal(r[0], b);
		assert.equal(r.at(-1), b + 0x1ffe0);
		assert.ok(r.every(L.rowWritable));
	}
	assert.deepEqual(touchedBlocks([0x00820010, 0x00800000, 0x00800010]), [0x00800000, 0x00820000]);
});

test("a radio changed anywhere in a block to be written is not written", async () => {
	const radio = new FakeRadio({ blockRewrite: "factory" });
	const { img, out, rows } = await readAndRename(radio);
	// another channel of the same block changed on the radio meanwhile
	const other = L.channelAddress(5);
	assert.ok(!rows.includes(other) && img.has(other, 16));
	radio.memory.rows.get(other)[3] ^= 0xff;
	const s = await session(radio);
	await assert.rejects(() => writeCodeplug(s, out, img, rows), /not what was read/);
	assert.deepEqual(radio.writes, []);
	await s.end(); // reads only: END
	assert.equal(new TextDecoder().decode(radio.link.written.at(-1)), "END");
	assert.equal(radio.memory.rows.get(other)[3], img.get(other, 16)[3] ^ 0xff); // nothing erased
});

test("a stop while the blocks are read writes nothing", async () => {
	const radio = new FakeRadio({ blockRewrite: "factory" });
	const before = radio.memory.clone();
	const { img, out, rows } = await readAndRename(radio);
	const controller = new AbortController();
	const s = new ProgrammingSession(radio.link, { signal: controller.signal });
	await s.enter();
	await s.identify();
	await assert.rejects(
		() => writeCodeplug(s, out, img, rows, { onProgress: (d, t, phase) => phase === "blocks" && d === 100 && controller.abort() }),
		/stopped/,
	);
	assert.deepEqual(radio.writes, []);
	await s.end();
	for (const a of before.addresses()) assert.deepEqual(radioRow(radio, a), before.rows.get(a));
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
	assert.deepEqual(radio.writes, []);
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
	assert.equal(writes, 2); // not retried
	assert.equal(radio.writes.length, 1);
	const before = radio.link.written.length;
	await s.end();
	assert.equal(radio.link.written.length, before);
});

for (const blockRewrite of ["deltamm", "factory"]) test(`an image file written to a radio (${blockRewrite}): read first, laid over, stale contact entries cleared`, async () => {
	// The radio holds the sample codeplug (four contacts) ...
	const radio = new FakeRadio({ blockRewrite });
	const before = radio.memory.clone();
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
	for (let a = L.CONTACT_IDS + 16; a < L.CONTACT_IDS + 48; a += 16) assert.deepEqual(radioRow(radio, a), FF);
	// Rows the file does not hold stay as the radio had them, in written blocks too.
	const blocks = touchedBlocks(rows);
	for (const a of before.addresses()) {
		if (!rows.includes(a) && !out.rows.has(a)) assert.deepEqual(radioRow(radio, a), before.rows.get(a), a.toString(16));
		if (!rows.includes(a) && out.rows.has(a)) assert.deepEqual(radioRow(radio, a), out.rows.get(a), a.toString(16));
	}
	assert.ok(blocks.length >= 3);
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
