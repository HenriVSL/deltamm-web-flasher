// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// DeltaMM's preferences record: decoding and editing it against a port of
// DeltaMM's own decoder (services/src/d878uv2_preferences.cpp and
// services/include/dmm/services/frequency_offset.h), the frequency offset's
// steps, and the record's way through a read, a write, a backup, a QDMR
// import and an image file written to a radio.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as L from "../static/js/codeplug/layout.js";
import * as P from "../static/js/codeplug/dmm_prefs.js";
import { emptyImage, FakeRadio, sampleImage, practiceRecord } from "../static/js/codeplug/fakeradio.js";
import { carryDmmPrefs, changes, decode, encode } from "../static/js/codeplug/model.js";
import { overlay, readCodeplug, touchedBlocks, writeCodeplug, writePlan } from "../static/js/codeplug/plan.js";
import { ProgrammingSession, TIMEOUT } from "../static/js/codeplug/protocol.js";
import { exportQdmr, importQdmr } from "../static/js/codeplug/qdmr.js";
import { CpsClient, readBackupOfKind, makeBackupFile, loadBackupFile } from "../static/js/flasher/backup.js";
import { SimRadio } from "../static/js/flasher/sim.js";
import { CodeplugImage } from "../static/js/codeplug/image.js";

TIMEOUT.reply = 100;
TIMEOUT.write = 100;

// --- A port of DeltaMM's decoder (oh6hl-main) ---

// lib::crc32: a nibble at a time.
const NIBBLES = [
	0x00000000, 0x1db71064, 0x3b6e20c8, 0x26d930ac, 0x76dc4190, 0x6b6b51f4, 0x4db26158, 0x5005713c,
	0xedb88320, 0xf00f9344, 0xd6d6a3e8, 0xcb61b38c, 0x9b64c2b0, 0x86d3d2d4, 0xa00ae278, 0xbdbdf21c,
];
function cxxCrc32(data, size) {
	let crc = 0xffffffff;
	for (let i = 0; i < size; i++) {
		crc = (crc ^ data[i]) >>> 0;
		crc = ((crc >>> 4) ^ NIBBLES[crc & 0xf]) >>> 0;
		crc = ((crc >>> 4) ^ NIBBLES[crc & 0xf]) >>> 0;
	}
	return ~crc >>> 0;
}

// RadioPreferences{} on this fork.
const CXX_DEFAULTS = {
	top: 0, clock: true, big: 0, middle: 0, beside: 0, bottom: 0, menuHelp: true, upDown: 0,
	dmrMicGainDb: null, fmMicGainDb: null, frequencyOffsetHz: 2000, clockUtc: false, aprsReceive: true, aprsAudible: false, mode: 0,
};

/// decodePreferences: null when DeltaMM takes the record as none.
function cxxDecode(r) {
	const Mark = [0x44, 0x4d, 0x4d, 0x52], CrcAt = 0x7c, FieldsAt = 6;
	const le32 = (r[CrcAt] | (r[CrcAt + 1] << 8) | (r[CrcAt + 2] << 16) | (r[CrcAt + 3] << 24)) >>> 0;
	if (!Mark.every((x, i) => r[i] === x) || r[4] !== 1 || r[5] > 118 || cxxCrc32(r, CrcAt) !== le32) return null;
	const end = FieldsAt + r[5];
	const byte = (at) => (at < end ? r[at] : null);
	const flag = (at, fb) => (byte(at) != null && byte(at) <= 1 ? byte(at) === 1 : fb);
	const choice = (at, count, fb) => (byte(at) != null && byte(at) < count ? byte(at) : fb);
	const upTo = (at, max) => (byte(at) != null && byte(at) <= max ? byte(at) : null);
	const signed16 = (at, limit, fb) => {
		const lo = byte(at), hi = byte(at + 1);
		if (lo == null || hi == null) return fb;
		const v = ((hi << 8) | lo) << 16 >> 16;
		return v >= -limit && v <= limit ? v : fb;
	};
	const d = CXX_DEFAULTS, F = FieldsAt, K = FieldsAt + 64;
	return {
		top: choice(F + 0, 4, d.top), clock: flag(F + 1, d.clock), big: choice(F + 2, 3, d.big), middle: choice(F + 3, 3, d.middle),
		beside: choice(F + 4, 4, d.beside), bottom: choice(F + 5, 4, d.bottom), menuHelp: flag(F + 6, d.menuHelp), upDown: choice(F + 7, 3, d.upDown),
		dmrMicGainDb: upTo(F + 8, 30), fmMicGainDb: upTo(F + 9, 24),
		aprsReceive: flag(K + 1, d.aprsReceive), aprsAudible: flag(K + 2, d.aprsAudible), mode: choice(K + 3, 2, d.mode),
		frequencyOffsetHz: signed16(F + 10, 5000, d.frequencyOffsetHz), clockUtc: flag(K + 0, d.clockUtc),
	};
}

/// encodePreferences: what DeltaMM itself writes (field bytes up to 80).
function cxxEncode(p) {
	const r = new Uint8Array(0x80).fill(0xff);
	r.set([0x44, 0x4d, 0x4d, 0x52, 1, 80]);
	const F = 6, K = 70;
	r[F] = p.top; r[F + 1] = p.clock ? 1 : 0; r[F + 2] = p.big; r[F + 3] = p.middle; r[F + 4] = p.beside; r[F + 5] = p.bottom;
	r[F + 6] = p.menuHelp ? 1 : 0; r[F + 7] = p.upDown; r[F + 8] = p.dmrMicGainDb ?? 0xff; r[F + 9] = p.fmMicGainDb ?? 0xff;
	r[F + 10] = p.frequencyOffsetHz & 0xff; r[F + 11] = (p.frequencyOffsetHz >> 8) & 0xff;
	r[K] = p.clockUtc ? 1 : 0; r[K + 1] = p.aprsReceive ? 1 : 0; r[K + 2] = p.aprsAudible ? 1 : 0; r[K + 3] = p.mode;
	const crc = cxxCrc32(r, 0x7c);
	for (let i = 0; i < 4; i++) r[0x7c + i] = (crc >>> (8 * i)) & 0xff;
	return r;
}

// FrequencyOffset with the RDA1846's 62.5 Hz tuning step: setHz(), then hz().
function cxxOffsetStep(hz) {
	const tuning = 62500, step = Math.floor((10000 + tuning - 1) / tuning) * tuning;
	const maxSteps = Math.floor((5000 * 1000) / step);
	const m = hz * 1000;
	let steps = m < 0 ? -Math.floor((-m + step / 2) / step) : Math.floor((m + step / 2) / step);
	steps = Math.max(-maxSteps, Math.min(maxSteps, steps));
	const milli = steps * step;
	return milli < 0 ? -Math.floor((-milli + 500) / 1000) : Math.floor((milli + 500) / 1000);
}

const absent = () => new Uint8Array(0x80).fill(0xff);
/// @p r with its checksum put right.
function sealed(r) {
	const crc = cxxCrc32(r, 0x7c);
	for (let i = 0; i < 4; i++) r[0x7c + i] = (crc >>> (8 * i)) & 0xff;
	return r;
}
const differing = (a, b) => [...a.keys()].filter((i) => a[i] !== b[i]);
const CRC_BYTES = [0x7c, 0x7d, 0x7e, 0x7f];

// --- The record ---

test("the CRC is zlib's CRC-32, as DeltaMM's lib::crc32", () => {
	assert.equal(P.crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
	const data = Uint8Array.from({ length: 0x7c }, (_, i) => (i * 37 + 11) & 0xff);
	assert.equal(P.crc32(data), cxxCrc32(data, data.length));
	assert.equal(P.crc32(data, 0x40), cxxCrc32(data, 0x40));
});

test("a record DeltaMM wrote decodes to its values; DeltaMM's defaults read as null", () => {
	const prefs = { ...CXX_DEFAULTS, top: 2, clock: false, bottom: 3, menuHelp: false, upDown: 1, dmrMicGainDb: 18, frequencyOffsetHz: -1250, clockUtc: true, mode: 1 };
	const r = cxxEncode(prefs);
	assert.deepEqual(cxxDecode(r), prefs);
	const info = P.parseRecord(r);
	assert.equal(info.state, "valid");
	assert.equal(info.length, 80);
	assert.deepEqual(info.values, {
		homeTop: 2, homeClock: 0, homeBig: 0, homeMiddle: 0, homeBeside: 0, homeBottom: 3, menuHelp: 0, upDown: 1,
		dmrMicGain: 18, fmMicGain: null, frequencyOffset: -1250, clockUtc: 1, aprsReceive: 1, aprsAudible: 0, mode: 1,
	});
	assert.equal(P.valueText("homeBottom", 3), "None");
	assert.equal(P.valueText("dmrMicGain", 18), "18 dB");
	assert.equal(P.valueText("fmMicGain", null), "default (the codeplug's level)");
	assert.equal(P.valueText("frequencyOffset", -1250), "-1250 Hz");
	assert.equal(P.valueText("frequencyOffset", null), "default (the firmware's default)");
});

test("all 0xFF is no record; a wrong mark, version, length or checksum is invalid, as DeltaMM takes it", () => {
	assert.deepEqual(P.parseRecord(absent()), { state: "absent" });
	assert.equal(cxxDecode(absent()), null);
	const good = cxxEncode(CXX_DEFAULTS);
	const bad = (fn) => {
		const r = good.slice();
		fn(r);
		return r;
	};
	for (const [r, why] of [
		[bad((r) => (r[0] = 0x64)), /mark/],
		[bad((r) => (r[4] = 2)), /version 2/],
		[bad((r) => (r[5] = 119)), /more than fit/],
		[bad((r) => (r[0x7f] ^= 1)), /checksum/],
		[bad((r) => (r[40] = 0)), /checksum/],
		[new Uint8Array(0x80), /mark/],
	]) {
		assert.equal(cxxDecode(r), null);
		const info = P.parseRecord(r);
		assert.equal(info.state, "invalid");
		assert.match(info.problem, why);
		assert.throws(() => P.setField(r, "frequencyOffset", 100), /not valid/);
	}
});

test("a record created from none holds only the offset; DeltaMM takes it with every other setting its default", () => {
	const r = P.setField(absent(), "frequencyOffset", 1938);
	assert.equal(P.recordProblem(r), "");
	assert.deepEqual(cxxDecode(r), { ...CXX_DEFAULTS, frequencyOffsetHz: 1938 });
	assert.deepEqual([...r.subarray(0, 6)], [0x44, 0x4d, 0x4d, 0x52, 1, 12]); // field bytes up to the offset only
	assert.deepEqual([...r.subarray(6, 16)], new Array(10).fill(0xff)); // read as their defaults
	assert.deepEqual([...r.subarray(16, 18)], [1938 & 0xff, 1938 >> 8]);
	assert.ok(r.subarray(18, 0x7c).every((x) => x === 0xff));
	assert.equal(P.parseRecord(r).values.frequencyOffset, 1938);
	for (const [k, v] of Object.entries(P.parseRecord(r).values)) if (k !== "frequencyOffset") assert.equal(v, null, k);
	// An empty record: DeltaMM's defaults throughout.
	assert.deepEqual(cxxDecode(P.newRecord()), CXX_DEFAULTS);
	// Nothing set on none stays none.
	assert.deepEqual(P.setField(absent(), "frequencyOffset", null), absent());
	assert.deepEqual(P.makeRecord({}), absent());
});

test("0xFFFF would be -1 Hz, so the default is written as 0x8000, which DeltaMM reads as its default", () => {
	const ffff = P.setField(absent(), "frequencyOffset", 0);
	ffff[16] = 0xff;
	ffff[17] = 0xff;
	assert.equal(cxxDecode(sealed(ffff)).frequencyOffsetHz, -1);
	const r = P.setField(cxxEncode({ ...CXX_DEFAULTS, frequencyOffsetHz: 300 }), "frequencyOffset", null);
	assert.deepEqual([...r.subarray(16, 18)], [0x00, 0x80]);
	assert.equal(cxxDecode(r).frequencyOffsetHz, CXX_DEFAULTS.frequencyOffsetHz);
	assert.equal(P.parseRecord(r).values.frequencyOffset, null);
});

test("an edit changes only the field's bytes and the checksum; unknown and fork bytes stay", () => {
	const r = cxxEncode({ ...CXX_DEFAULTS, top: 1, dmrMicGainDb: 20, frequencyOffsetHz: 500, clockUtc: true });
	// bytes of fields this editor does not know: a later shared field, the fork's free bytes
	r[18] = 0x12;
	r[60] = 0x34;
	r[80] = 0x56;
	sealed(r);
	const out = P.setField(r, "frequencyOffset", -2000);
	assert.deepEqual(differing(r, out).filter((i) => !CRC_BYTES.includes(i)), [16, 17]);
	assert.equal(out[5], 80, "the length stays");
	assert.deepEqual(cxxDecode(out), { ...cxxDecode(r), frequencyOffsetHz: -2000 });
	assert.equal(P.parseRecord(out).values.frequencyOffset, -2000);
	// and back: the record is as before
	assert.deepEqual(P.setField(out, "frequencyOffset", 500), r);
	assert.deepEqual(P.setField(r, "frequencyOffset", 500), r);
});

test("a shorter record (upstream's 8 field bytes) grows only to the offset; stale bytes it brings into use read as defaults", () => {
	const r = absent();
	r.set([0x44, 0x4d, 0x4d, 0x52, 1, 8, 1, 0, 2, 1, 1, 2, 0, 2]);
	r[14] = 5; // past the field bytes: not a microphone gain DeltaMM uses
	r[15] = 0xff;
	r[100] = 0x77;
	sealed(r);
	const before = cxxDecode(r);
	assert.equal(before.dmrMicGainDb, null);
	const out = P.setField(r, "frequencyOffset", 250);
	assert.equal(out[5], 12);
	assert.deepEqual(cxxDecode(out), { ...before, frequencyOffsetHz: 250 });
	assert.equal(out[14], 0xff, "the stale byte now in use reads as the default");
	assert.equal(out[100], 0x77);
	assert.deepEqual(differing(r, out).filter((i) => !CRC_BYTES.includes(i)), [5, 14, 16, 17]);
});

test("the offset goes in whole steps of 62.5 Hz up to 5000 Hz, rounded and clamped as DeltaMM does", () => {
	assert.equal(P.OFFSET_STEP_MILLI_HZ, 62500);
	assert.equal(P.OFFSET_MAX_STEPS, 80);
	const cases = [
		[0, 0, 0], [31.2, 0, 0], [31.25, 1, 63], [62.5, 1, 63], [100, 2, 125], [-31.25, -1, -63], [-100, -2, -125],
		[1937.5, 31, 1938], [1938, 31, 1938], [2000, 32, 2000], [5000, 80, 5000], [5031, 80, 5000], [-5031, -80, -5000],
	];
	for (const [hz, steps, stored] of cases) {
		const r = P.roundOffset(hz);
		assert.equal(r.steps, steps, `${hz}`);
		assert.equal(r.hz, stored, `${hz}`);
		assert.equal(r.clamped, false, `${hz}`);
		if (Number.isInteger(hz)) assert.equal(cxxOffsetStep(hz), stored, `${hz} as DeltaMM loads it`);
	}
	for (const hz of [5032, 6000, 32767, -5032, -9999]) {
		const r = P.roundOffset(hz);
		assert.equal(r.clamped, true);
		assert.equal(r.hz, Math.sign(hz) * 5000);
		assert.equal(cxxOffsetStep(hz), r.hz);
	}
	// every stored value is a fixed point of DeltaMM's load
	for (let s = -80; s <= 80; s++) {
		const stored = P.roundOffset(s * 62.5).hz;
		assert.equal(P.roundOffset(stored).steps, s);
		assert.equal(cxxOffsetStep(stored), stored);
	}
	assert.equal(P.offsetText(1938), "+1937.5 Hz");
	assert.equal(P.offsetText(0), "0 Hz");
	assert.equal(P.offsetText(-2000), "-2000 Hz");
	assert.equal(P.offsetText(-63), "-62.5 Hz");
	assert.equal(P.offsetText(190), "+187.5 Hz"); // a value DeltaMM did not write: the step it applies
	assert.throws(() => P.setField(absent(), "frequencyOffset", 5001), /-5000 to 5000/);
	assert.throws(() => P.setField(absent(), "frequencyOffset", 1.5), /whole number/);
});

// --- The record in the editor ---

async function session(radio) {
	const s = new ProgrammingSession(radio.link);
	await s.enter();
	await s.identify();
	return s;
}

async function readRadio(radio) {
	const s = await session(radio);
	const img = await readCodeplug(s);
	await s.leave();
	return img;
}

// unheld rows read as 0xFF (the factory emulation drops erased rows not written)
const radioRecord = (radio) => {
	const out = absent();
	for (let i = 0; i < 0x80; i += 16) out.set(radio.memory.rows.get(L.DMM_PREFS + i) ?? new Uint8Array(16).fill(0xff), i);
	return out;
};
const PREF_ROWS = Array.from({ length: L.DMM_PREFS_BYTES / 16 }, (_, i) => L.DMM_PREFS + i * 16);

test("every read takes the record; the model shows it", async () => {
	assert.ok(L.FIXED_RANGES.some(([a, n]) => a === L.DMM_PREFS && n === 0x80));
	assert.ok(PREF_ROWS.every(L.rowWritable));
	assert.equal(touchedBlocks([L.DMM_PREFS])[0], L.CHANNELS, "the record shares the first channel bank's block");

	const plain = await readRadio(new FakeRadio());
	assert.ok(plain.has(L.DMM_PREFS, 0x80));
	assert.equal(decode(plain).dmmPrefs.state, "absent");
	assert.equal(decode(plain).dmmPrefs.offsetHz, null);

	const radio = new FakeRadio({ dmmPrefs: { frequencyOffset: 1938, dmrMicGain: 18 } });
	const reads = [];
	const s = await session(radio);
	const orig = s.readRow.bind(s);
	s.readRow = (a) => (reads.push(a), orig(a));
	const img = await readCodeplug(s);
	await s.leave();
	for (const a of PREF_ROWS) assert.ok(reads.includes(a), a.toString(16));
	const p = decode(img).dmmPrefs;
	assert.equal(p.state, "valid");
	assert.equal(p.offsetHz, 1938);
	assert.equal(p.values.dmrMicGain, 18);
	assert.equal(p.values.menuHelp, null);

	const bad = decode(await readRadio(new FakeRadio({ dmmPrefs: "invalid" }))).dmmPrefs;
	assert.equal(bad.state, "invalid");
	assert.match(bad.problem, /checksum/);
	assert.equal(bad.offsetHz, null);
});

test("an image without the record (an older file) decodes; its DeltaMM settings cannot be changed", () => {
	const img = sampleImage();
	for (const a of PREF_ROWS) img.rows.delete(a);
	const m = decode(img);
	assert.equal(m.dmmPrefs.state, "unread");
	assert.deepEqual(writePlan(encode(m, img.clone()), img), []);
	m.dmmPrefs.offsetHz = 100;
	assert.throws(() => encode(m, img.clone()), /not read/);
});

for (const blockRewrite of ["deltamm", "factory"]) {
	test(`setting the offset on a radio without a record (${blockRewrite}): the record is created, the block is kept`, async () => {
		const radio = new FakeRadio({ blockRewrite });
		const before = radio.memory.clone();
		const img = await readRadio(radio);
		const m = decode(img);
		m.dmmPrefs.offsetHz = P.roundOffset(1937.5).hz;
		assert.equal(changes(m).dmmPrefs.changed, 1);
		const out = encode(m, img.clone());
		const rows = writePlan(out, img);
		assert.deepEqual(rows, [L.DMM_PREFS, L.DMM_PREFS + 0x10, L.DMM_PREFS + 0x70]); // header, offset, checksum
		const s = await session(radio);
		const done = await writeCodeplug(s, out, img, rows);
		assert.deepEqual(done.blocks, [L.CHANNELS]);
		// the channels of the block went again with it
		const ch0 = L.channelAddress(0);
		assert.ok(radio.writes.includes(ch0));
		for (const a of before.addresses()) if (!PREF_ROWS.includes(a)) assert.deepEqual(radio.memory.rows.get(a) ?? new Uint8Array(16).fill(0xff), before.rows.get(a), a.toString(16));
		assert.deepEqual(cxxDecode(radioRecord(radio)), { ...CXX_DEFAULTS, frequencyOffsetHz: 1938 });
		const back = decode(await readRadio(radio));
		assert.equal(back.dmmPrefs.state, "valid");
		assert.equal(back.dmmPrefs.offsetHz, 1938);
		assert.equal(back.channels.length, 7);
	});
}

for (const blockRewrite of ["deltamm", "factory"]) {
	test(`a channel edit re-sends the record with its block (${blockRewrite}); it survives unchanged`, async () => {
		const radio = new FakeRadio({ blockRewrite, dmmPrefs: { frequencyOffset: -500, homeTop: 1, clockUtc: 1 } });
		const record = radioRecord(radio);
		const img = await readRadio(radio);
		const m = decode(img);
		m.channels[0].name = "Renamed";
		const out = encode(m, img.clone());
		const rows = writePlan(out, img);
		assert.ok(!rows.some((a) => PREF_ROWS.includes(a)), "the record itself does not change");
		const s = await session(radio);
		await writeCodeplug(s, out, img, rows);
		// every record row holding data goes again (rows all 0xFF read the same unwritten)
		const held = PREF_ROWS.filter((a, i) => !record.subarray(i * 16, i * 16 + 16).every((x) => x === 0xff));
		assert.ok(held.length >= 3);
		for (const a of held) assert.ok(radio.writes.includes(a), `record row ${a.toString(16)} re-sent`);
		assert.deepEqual(radioRecord(radio), record);
		const back = decode(await readRadio(radio));
		assert.equal(back.channels[0].name, "Renamed");
		assert.equal(back.dmmPrefs.offsetHz, -500);
	});
}

test("an edited record keeps every other byte; the default goes back as 0x8000; undo-able plain data", async () => {
	const radio = new FakeRadio({ dmmPrefs: { frequencyOffset: 1000, homeTop: 2, fmMicGain: 20, aprsAudible: 1 } });
	const record = radioRecord(radio);
	const img = await readRadio(radio);
	const m = decode(img);
	const copy = structuredClone(m);
	assert.deepEqual(copy.dmmPrefs, m.dmmPrefs);
	m.dmmPrefs.offsetHz = 250;
	let out = encode(m, img.clone());
	let now = out.get(L.DMM_PREFS, 0x80);
	assert.deepEqual(differing(record, now).filter((i) => !CRC_BYTES.includes(i)), [16, 17]);
	assert.deepEqual(cxxDecode(now), { ...cxxDecode(record), frequencyOffsetHz: 250 });
	m.dmmPrefs.offsetHz = null;
	now = encode(m, img.clone()).get(L.DMM_PREFS, 0x80);
	assert.deepEqual([...now.subarray(16, 18)], [0x00, 0x80]);
	assert.equal(cxxDecode(now).frequencyOffsetHz, CXX_DEFAULTS.frequencyOffsetHz);
	// unchanged: nothing written
	m.dmmPrefs.offsetHz = 1000;
	assert.equal(changes(m).dmmPrefs.changed, 0);
	out = encode(m, img.clone());
	assert.deepEqual(writePlan(out, img), []);
});

test("an invalid record is not overwritten unless replaced on request", async () => {
	const radio = new FakeRadio({ dmmPrefs: "invalid" });
	const img = await readRadio(radio);
	const m = decode(img);
	m.dmmPrefs.offsetHz = 100;
	assert.throws(() => encode(m, img.clone()), /not valid/);
	m.dmmPrefs.replace = true;
	const out = encode(m, img.clone());
	assert.deepEqual(cxxDecode(out.get(L.DMM_PREFS, 0x80)), { ...CXX_DEFAULTS, frequencyOffsetHz: 100 });
	// replaced with nothing set: back to no record
	m.dmmPrefs.offsetHz = null;
	assert.deepEqual(encode(m, img.clone()).get(L.DMM_PREFS, 0x80), absent());
});

test("a QDMR import keeps the record and an edit to it; YAML has no field for it", () => {
	const img = sampleImage();
	img.set(L.DMM_PREFS, practiceRecord({ frequencyOffset: 750 }));
	const m = decode(img);
	const yaml = exportQdmr(m);
	assert.ok(!/offset|DMMR|deltamm/i.test(yaml));
	const target = decode(img);
	importQdmr(target, yaml);
	assert.deepEqual(target.dmmPrefs, m.dmmPrefs);
	assert.deepEqual(writePlan(encode(target, img.clone()), img), []);
	target.dmmPrefs.offsetHz = -750;
	importQdmr(target, yaml);
	assert.equal(target.dmmPrefs.offsetHz, -750);
	const out = encode(target, img.clone());
	assert.deepEqual(writePlan(out, img).filter((a) => PREF_ROWS.includes(a)), [L.DMM_PREFS + 0x10, L.DMM_PREFS + 0x70]); // offset, checksum
	assert.equal(P.parseRecord(out.get(L.DMM_PREFS, 0x80)).values.frequencyOffset, -750);
});

test("an image file written to a radio leaves the radio its own record; an edit goes on top", async () => {
	const radio = new FakeRadio({ dmmPrefs: { frequencyOffset: -500, homeTop: 3 } });
	const fileImg = sampleImage();
	fileImg.set(L.DMM_PREFS, practiceRecord({ frequencyOffset: 1500, menuHelp: 0 }));
	const fileModel = decode(fileImg);
	fileModel.channels[1].name = "From file";

	const write = async (model) => {
		const now = await readRadio(radio);
		const merged = overlay(now, encode(model, fileImg.clone()));
		const onRadio = decode(merged);
		carryDmmPrefs(model, onRadio);
		const out = encode(onRadio, merged, { force: true });
		const s = await session(radio);
		await writeCodeplug(s, out, now, writePlan(out, now));
	};
	await write(fileModel);
	let back = decode(await readRadio(radio));
	assert.equal(back.channels[1].name, "From file");
	assert.equal(back.dmmPrefs.offsetHz, -500, "the radio's own offset");
	assert.equal(back.dmmPrefs.values.homeTop, 3);
	assert.equal(back.dmmPrefs.values.menuHelp, null);

	fileModel.dmmPrefs.offsetHz = 125;
	await write(fileModel);
	back = decode(await readRadio(radio));
	assert.equal(back.dmmPrefs.offsetHz, 125);
	assert.equal(back.dmmPrefs.values.homeTop, 3, "the radio's other DeltaMM settings stay");
	assert.equal(back.dmmPrefs.values.menuHelp, null);
});

test("a complete backup's codeplug image holds the record", async () => {
	const codeplug = sampleImage();
	const record = practiceRecord({ frequencyOffset: 2000, clockUtc: 1 });
	codeplug.set(L.DMM_PREFS, record);
	const radio = new SimRadio({ state: "normal", codeplug });
	const link = radio.link();
	const client = new CpsClient(link);
	await client.enter();
	const identity = await client.identify();
	const backup = await readBackupOfKind(client, identity, { kind: "complete" });
	await client.leave();
	assert.deepEqual(backup.codeplug.image.get(L.DMM_PREFS, 0x80), record);
	const loaded = await loadBackupFile(new Blob([await makeBackupFile(backup)]));
	assert.ok(loaded.verified, loaded.problems.join("; "));
	const img = CodeplugImage.parse(loaded.codeplug.bytes ?? loaded.codeplug.image.serialize());
	assert.deepEqual(img.get(L.DMM_PREFS, 0x80), record);
	assert.equal(decode(img).dmmPrefs.offsetHz, 2000);
});

test("the practice codeplug has no record, as a radio DeltaMM never wrote it on", () => {
	assert.deepEqual(emptyImage().get(L.DMM_PREFS, 0x80), absent());
	assert.deepEqual(sampleImage().get(L.DMM_PREFS, 0x80), absent());
	assert.deepEqual(radioRecord(new FakeRadio({ dmmPrefs: "absent" })), absent());
});
