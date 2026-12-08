// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// Decoding synthetic codeplugs laid out as DeltaMM's own tests lay them out
// (tests/services/test_d878uv2_codeplug.cpp), and edits encoded back in place.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as L from "../static/js/codeplug/layout.js";
import { emptyImage } from "../static/js/codeplug/fakeradio.js";
import { addEntry, changes, decode, deleteEntry, encode, usedSlots } from "../static/js/codeplug/model.js";
import { parseFrequency, parseTone, formatFrequency, toneText } from "../static/js/codeplug/fields.js";

// DeltaMM's sample channel: receive 145.600 MHz, -600 kHz, 25 kHz, analog,
// high power, CTCSS 88.5 Hz on transmit, DCS 023 inverted on receive.
function sampleRecord() {
	const r = new Uint8Array(64);
	r.set([0x14, 0x56, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00]);
	r[8] = 0x00 | (2 << 2) | 0x10 | (2 << 6);
	r[9] = 2 | (1 << 2);
	r[0x0a] = 9;
	r[0x0e] = 19;
	r[0x0f] = 0x02;
	r[0x19] = 1 << 4;
	r.set(Buffer.from("RPT 2M"), 0x23);
	return r;
}

// An image with @p records (slot -> 64 bytes) placed and marked in use.
function withChannels(records) {
	const img = emptyImage();
	const bitmap = img.get(L.CHANNEL_BITMAP, 0x200);
	for (const [slot, r] of Object.entries(records)) {
		img.create(L.channelAddress(+slot), 64);
		img.set(L.channelAddress(+slot), r);
		img.create(L.channelAddress(+slot) + L.CHANNEL_EXT_OFFSET, 64);
		bitmap[slot >> 3] |= 1 << (slot & 7);
	}
	img.set(L.CHANNEL_BITMAP, bitmap);
	return img;
}

test("a channel record decodes to frequencies, mode, power and tones", () => {
	const m = decode(withChannels({ 0: sampleRecord() }));
	const c = m.channels[0];
	assert.equal(c.rxHz, 145600000);
	assert.equal(c.txHz, 145000000);
	assert.equal(c.mode, 0);
	assert.equal(c.power, 2);
	assert.equal(c.wide, true);
	assert.equal(c.rxOnly, false);
	assert.deepEqual(c.txTone, { ctcss: 885 });
	assert.deepEqual(c.rxTone, { dcs: 19, inverted: true });
	assert.equal(toneText(c.rxTone), "D023I");
	assert.equal(c.name, "RPT 2M");
});

test("plus offset, simplex, digital, custom tone; slots not in the bitmap are not channels", () => {
	const r = sampleRecord();
	const plus = r.slice();
	plus[8] = (plus[8] & 0x3f) | (1 << 6);
	const simplex = r.slice();
	simplex[8] &= 0x3f;
	const custom = r.slice();
	custom[8] = (custom[8] & ~3) | 1;
	custom[0x0a] = 51;
	custom[0x10] = 0xd2;
	custom[0x11] = 0x04;
	const m = decode(withChannels({ 0: plus, 2: simplex, 5: custom }));
	assert.deepEqual(m.channels.map((c) => c.slot), [0, 2, 5]);
	assert.equal(m.channels[0].txHz, 146200000);
	assert.equal(m.channels[1].txHz, 145600000);
	assert.equal(m.channels[2].mode, 1);
	assert.deepEqual(m.channels[2].txTone, { ctcss: 1234 });
});

test("a digital channel's colour code, slot, contact, radio ID, group list and roaming", () => {
	const r = sampleRecord();
	r[8] = (r[8] & ~3) | 1;
	r[0x14] = 0x34;
	r[0x15] = 0x12;
	r[0x18] = 2;
	r[0x1c] = 5;
	r[0x20] = 0x07;
	r[0x21] = 0x01;
	r[0x1b] = 0xff;
	const other = r.slice();
	other[0x21] = 0;
	other[0x1c] = 0xff;
	other[0x34] = 0x04; // excluded from roaming
	const m = decode(withChannels({ 0: r, 1: other }));
	const [a, b] = m.channels;
	assert.equal(a.colorCode, 7);
	assert.equal(a.timeSlot, 2);
	assert.equal(a.contact, 0x1234);
	assert.equal(a.radioId, 2);
	assert.equal(a.groupList, 5);
	assert.equal(a.scanList, null);
	assert.equal(a.roaming, true);
	assert.equal(b.timeSlot, 1);
	assert.equal(b.groupList, null);
	assert.equal(b.roaming, false);
});

test("zones, contacts (inverted bitmap), radio IDs and settings", () => {
	const img = withChannels({ 0: sampleRecord(), 2: sampleRecord() });
	img.set(L.ZONE_BITMAP, Uint8Array.of(0x01));
	img.create(L.ZONE_CHANNELS, 0x200, 0xff);
	img.set(L.ZONE_CHANNELS, Uint8Array.of(0x02, 0x00, 0x00, 0x00, 0xff, 0xff));
	img.create(L.ZONE_NAMES, 0x20, 0);
	img.set(L.ZONE_NAMES, Buffer.from("Repeaters"));
	const s = img.get(L.SETTINGS, 0x100);
	s[0x1f] = 0;
	s[0x20] = 0;
	s[0xdc] = 1;
	s[0xe7] = 1;
	img.set(L.SETTINGS, s);
	// contact 1001 in use, 1000 not: a group call to talkgroup 2441
	const cb = img.get(L.CONTACT_BITMAP, L.CONTACT_BITMAP_BYTES);
	cb[125] = 0xfd;
	img.set(L.CONTACT_BITMAP, cb);
	img.create(L.contactGroupAddress(1001), L.CONTACT_GROUP_BYTES, 0);
	assert.equal(L.contactAddress(1001), 0x026c0000 + 0x64);
	const contact = new Uint8Array(0x64);
	contact[0] = 1;
	contact.set(Buffer.from("Suomi"), 1);
	contact.set([0x00, 0x00, 0x24, 0x41], 0x23);
	img.set(L.contactAddress(1001), contact);
	// radio ID 2: 7654321
	img.set(L.RADIO_ID_BITMAP, Uint8Array.of(0x04));
	img.create(L.RADIO_IDS + 2 * 0x20, 0x20, 0);
	img.set(L.RADIO_IDS + 2 * 0x20, Uint8Array.of(0x07, 0x65, 0x43, 0x21, 0, ...Buffer.from("Mine")));

	const m = decode(img);
	assert.equal(m.zones.length, 1);
	assert.equal(m.zones[0].name, "Repeaters");
	assert.deepEqual(m.zones[0].members, [2, 0]);
	assert.equal(m.settings.zoneA, m.zones[0].id);
	assert.equal(m.settings.roamingZone, 1);
	assert.equal(m.settings.autoRoam, true);
	assert.deepEqual(m.contacts.map((c) => [c.slot, c.name, c.type, c.number]), [[1001, "Suomi", 1, 2441]]);
	assert.deepEqual(m.radioIds.map((r) => [r.slot, r.number, r.name]), [[2, 7654321, "Mine"]]);
});

test("roaming channels and a roaming zone, as DeltaMM's roaming test lays them out", () => {
	const img = emptyImage();
	img.set(L.ROAMING_CHANNEL_BITMAP, Uint8Array.of(0x0b)); // 0, 1, 3
	const repeater = (i, bcd, cc, name) => {
		const r = new Uint8Array(0x20);
		r.set(bcd);
		r[8] = cc;
		r.set(Buffer.from(name), 0x0a);
		img.create(L.ROAMING_CHANNELS + i * 0x20, 0x20);
		img.set(L.ROAMING_CHANNELS + i * 0x20, r);
	};
	repeater(0, [0x43, 0x82, 0x00, 0x00, 0x43, 0x06, 0x00, 0x00], 16, "SITE A");
	repeater(1, [0x43, 0x82, 0x12, 0x50, 0x43, 0x06, 0x12, 0x50], 3, "SITE B");
	repeater(3, [0x00, 0x00, 0x00, 0x00, 0x43, 0x06, 0x37, 0x50], 1, "NO RX");
	img.set(L.ROAMING_ZONE_BITMAP, Uint8Array.of(0x02));
	const zone = new Uint8Array(0x80).fill(0xff);
	zone.set([1, 2, 3, 0]);
	zone.fill(0, 0x40);
	zone.set(Buffer.from("NETWORK"), 0x40);
	img.create(L.ROAMING_ZONES + 0x80, 0x80);
	img.set(L.ROAMING_ZONES + 0x80, zone);
	const m = decode(img);
	assert.deepEqual(m.roamingChannels.map((r) => [r.slot, r.name, r.rxHz, r.txHz, r.colorCode]), [
		[0, "SITE A", 438200000, 430600000, null],
		[1, "SITE B", 438212500, 430612500, 3],
		[3, "NO RX", 0, 430637500, 1],
	]);
	assert.deepEqual(m.roamingZones.map((z) => [z.slot, z.name, z.members]), [[1, "NETWORK", [1, 2, 3, 0]]]);
});

// --- Encoding ---

function base() {
	const r = sampleRecord();
	// bytes the editor does not know, which must survive edits
	for (const at of [0x12, 0x13, 0x1a, 0x1d, 0x1e, 0x1f, 0x22, 0x33, 0x35, 0x36, 0x38, 0x39, 0x3a, 0x3b, 0x3e, 0x3f]) r[at] = 0xa0 + at;
	const img = withChannels({ 0: r, 1: sampleRecord(), 7: sampleRecord() });
	img.set(L.channelAddress(0) + L.CHANNEL_EXT_OFFSET, Uint8Array.from({ length: 64 }, (_, i) => i));
	return img;
}

function diffBytes(a, b) {
	const out = [];
	for (const addr of new Set([...a.addresses(), ...b.addresses()])) {
		const x = a.rows.get(addr), y = b.rows.get(addr);
		for (let i = 0; i < 16; i++) if (x?.[i] !== y?.[i]) out.push(addr + i);
	}
	return out.sort((p, q) => p - q);
}

test("an unchanged model encodes to the same bytes", () => {
	const img = base();
	assert.deepEqual(diffBytes(encode(decode(img), img.clone()), img), []);
});

test("editing a name and frequencies patches only those bytes", () => {
	const img = base();
	const m = decode(img);
	m.channels[0].name = "RPT 2X";
	m.channels[0].rxHz = 145612500;
	m.channels[0].txHz = 145012500;
	const out = encode(m, img.clone());
	const at = L.channelAddress(0);
	// name byte 5, BCD receive bytes 2-3 (the offset stays 600 kHz)
	assert.deepEqual(diffBytes(out, img), [at + 2, at + 3, at + 0x23 + 5]);
	const back = decode(out).channels[0];
	assert.equal(back.name, "RPT 2X");
	assert.equal(back.txHz, 145012500);
});

test("tones, mode, colour code: each edit touches its own bits", () => {
	const img = base();
	const m = decode(img);
	const c = m.channels[0];
	c.rxTone = parseTone("123.4"); // not on the list: the custom tone
	c.txTone = null;
	const out = encode(m, img.clone());
	const back = decode(out).channels[0];
	assert.deepEqual(back.rxTone, { ctcss: 1234 });
	assert.equal(back.txTone, null);
	const at = L.channelAddress(0);
	assert.deepEqual(diffBytes(out, img), [at + 9, at + 0x0b, at + 0x10, at + 0x11]);

	const m2 = decode(img);
	m2.channels[0].mode = 1;
	m2.channels[0].colorCode = 5;
	m2.channels[0].roaming = false;
	const out2 = encode(m2, img.clone());
	const ext = at + L.CHANNEL_EXT_OFFSET;
	assert.deepEqual(diffBytes(out2, img), [at + 8, at + 0x20, at + 0x34, ext + 3]);
	assert.equal(out2.get(ext + 3, 1)[0], 5);
});

test("a new channel takes a free slot, blank bytes and its bitmap bit; deleting clears the bit", () => {
	const img = base();
	const m = decode(img);
	const c = addEntry(m, "channels", { name: "New", rxHz: 433500000, txHz: 433500000 });
	assert.equal(c.slot, 8);
	deleteEntry(m, "channels", m.channels.find((x) => x.slot === 1));
	const out = encode(m, img.clone());
	assert.deepEqual(usedSlots(out, "channels"), [0, 7, 8]);
	const back = decode(out);
	const n = back.channels.find((x) => x.slot === 8);
	assert.equal(n.name, "New");
	assert.equal(n.rxHz, 433500000);
	assert.equal(n.scanList, null);
	assert.equal(n.groupList, null);
	// the deleted channel's bytes stay; only its bit changed
	assert.deepEqual(out.get(L.channelAddress(1), 64), img.get(L.channelAddress(1), 64));
	assert.deepEqual(changes(m).channels, { added: 1, changed: 0, removed: 1 });
});

test("a duplicate copies the bytes the editor does not know", () => {
	const img = base();
	const m = decode(img);
	const { slot, _orig, ...values } = m.channels[0];
	const d = addEntry(m, "channels", { ...structuredClone(values), name: "Copy" }, slot);
	const out = encode(m, img.clone());
	const a = out.get(L.channelAddress(0), 64), b = out.get(L.channelAddress(d.slot), 64);
	for (let i = 0; i < 64; i++) if (i < 0x23 || i >= 0x33) assert.equal(b[i], a[i], `byte ${i}`);
	// the extension too, but for its transmit colour code, which follows the channel's
	const ea = out.get(L.channelAddress(0) + L.CHANNEL_EXT_OFFSET, 64), eb = out.get(L.channelAddress(d.slot) + L.CHANNEL_EXT_OFFSET, 64);
	for (let i = 0; i < 64; i++) assert.equal(eb[i], i === 3 ? d.colorCode : ea[i], `extension byte ${i}`);
});

function withContacts() {
	const img = emptyImage();
	const m = decode(img);
	for (const [name, number, type] of [["TG 91", 91, 1], ["Alice", 2441, 0], ["TG 2441", 2441, 1], ["TG 9", 9, 1]]) {
		addEntry(m, "contacts", { name, number, type });
	}
	const ch = addEntry(m, "channels", { name: "D", mode: 1, contact: 1 });
	addEntry(m, "groupLists", { name: "G", members: [0, 3] });
	void ch;
	return encode(m, img);
}

test("contacts: the index list and the sorted ID table are rebuilt", () => {
	const img = withContacts();
	const ids = img.get(L.CONTACT_IDS, 48);
	const entries = [];
	for (let i = 0; i < 6; i++) entries.push([Buffer.from(ids).readUInt32LE(i * 8), Buffer.from(ids).readUInt32LE(i * 8 + 4)]);
	// key = BCD << 1 | talkgroup
	assert.deepEqual(entries.slice(0, 4), [[(0x9 << 1) | 1, 3], [(0x91 << 1) | 1, 0], [0x2441 << 1, 1], [(0x2441 << 1) | 1, 2]]);
	assert.deepEqual(entries[4], [0xffffffff, 0xffffffff]);
	assert.deepEqual(Array.from(img.get(L.CONTACT_INDEX, 16)), [0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0]);

	// Deleting a contact: out of its group lists, the tables shrink, the rest becomes 0xFF.
	const m = decode(img);
	assert.throws(() => deleteEntry(m, "contacts", m.contacts[1]), /Still used by channel/);
	deleteEntry(m, "contacts", m.contacts[0]);
	assert.deepEqual(m.groupLists[0].members, [3]);
	const out = encode(m, img.clone());
	const back = decode(out);
	assert.deepEqual(back.contacts.map((c) => c.slot), [1, 2, 3]);
	assert.deepEqual(Array.from(out.get(L.CONTACT_INDEX, 16)), [1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 0xff, 0xff, 0xff, 0xff]);
	assert.deepEqual(Array.from(out.get(L.CONTACT_IDS + 24, 16)), new Array(16).fill(0xff));
	assert.deepEqual(back.contactOrder, [1, 2, 3]);
});

test("contact names alone leave the tables alone", () => {
	const img = withContacts();
	const m = decode(img);
	m.contacts[2].name = "Renamed";
	const out = encode(m, img.clone());
	assert.deepEqual(diffBytes(out, img).filter((a) => a >= L.CONTACT_IDS || (a >= L.CONTACT_INDEX && a < L.CONTACT_INDEX + 0x10000)), []);
});

test("zones keep their slots until reordered; then the settings follow", () => {
	const img = base();
	const m = decode(img);
	for (const name of ["A", "B", "C"]) addEntry(m, "zones", { name, members: [0] });
	m.settings.zoneA = m.zones[2].id; // C
	const one = encode(m, img.clone());
	let back = decode(one);
	assert.deepEqual(back.zones.map((z) => [z.slot, z.name]), [[0, "A"], [1, "B"], [2, "C"]]);
	assert.equal(one.get(L.SETTINGS + 0x1f, 1)[0], 2);

	// delete B: C keeps slot 2
	deleteEntry(back, "zones", back.zones[1]);
	const two = encode(back, one.clone());
	back = decode(two);
	assert.deepEqual(back.zones.map((z) => [z.slot, z.name]), [[0, "A"], [2, "C"]]);

	// move C first: renumbered 0, 1 and zone A follows C
	back.zones.reverse();
	back.zones[0].hidden = true;
	const three = encode(back, two.clone());
	const end = decode(three);
	assert.deepEqual(end.zones.map((z) => [z.slot, z.name, z.hidden]), [[0, "C", true], [1, "A", false]]);
	assert.equal(three.get(L.SETTINGS + 0x1f, 1)[0], 0);
	assert.equal(end.settings.zoneA, end.zones[0].id);
});

test("deleting a channel takes it out of zones, scan lists and APRS", () => {
	const img = base();
	const m = decode(img);
	addEntry(m, "zones", { name: "Z", members: [7, 0, 1] });
	addEntry(m, "scanLists", { name: "S", members: [0, 7], primary: 7 });
	m.settings.aprsChannels[0] = 7;
	deleteEntry(m, "channels", m.channels.find((c) => c.slot === 7));
	assert.deepEqual(m.zones[0].members, [0, 1]);
	assert.deepEqual(m.scanLists[0].members, [0]);
	assert.equal(m.scanLists[0].primary, null);
	assert.equal(m.settings.aprsChannels[0], L.APRS_CURRENT_CHANNEL);
	const back = decode(encode(m, img.clone()));
	assert.deepEqual(back.zones[0].members, [0, 1]);
	assert.equal(back.scanLists[0].primary, null);
	assert.equal(back.settings.aprsChannels[0], L.APRS_CURRENT_CHANNEL);
});

test("frequency and tone texts", () => {
	assert.equal(parseFrequency("145.5"), 145500000);
	assert.equal(parseFrequency("439.5625 MHz"), 439562500);
	assert.equal(parseFrequency("430500 kHz"), 430500000);
	assert.equal(parseFrequency("1.2.3"), null);
	assert.equal(formatFrequency(145500000), "145.5000");
	assert.equal(formatFrequency(439562500), "439.5625");
	assert.equal(formatFrequency(145512340), "145.51234");
	assert.deepEqual(parseTone("D023N"), { dcs: 19, inverted: false });
	assert.deepEqual(parseTone("i754"), { dcs: 0o754, inverted: true });
	assert.equal(parseTone(""), null);
	assert.throws(() => parseTone("12"));
});
