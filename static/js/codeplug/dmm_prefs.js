// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// DeltaMM's preferences record: 128 bytes inside the codeplug (layout.js
// DMM_PREFS) for settings of DeltaMM's own that the codeplug has no field
// for. The factory firmware ignores it. Facts from DeltaMM's
// services/src/d878uv2_preferences.cpp and docs/settings-storage.md:
//
//   0      the mark "DMMR"
//   4      the format version, 1
//   5      how many field bytes follow (at most 118)
//   6      the fields, each at a fixed place; unused bytes 0xFF
//   0x7C   CRC-32 (zlib) of bytes 0..0x7B, little-endian
//
// A record with another mark or version, too many field bytes or a wrong
// checksum counts as none: DeltaMM then uses its build's defaults. A field
// past the stated field bytes, or holding a value out of range, reads as
// its default.
//
// Editing changes only the bytes of the field edited (and the length and
// checksum); every other byte, fields this editor does not know included,
// stays as it was.

export const RECORD_BYTES = 0x80;
export const VERSION = 1;
const MARK = [0x44, 0x4d, 0x4d, 0x52]; // "DMMR"
const VERSION_AT = 4;
const LENGTH_AT = 5;
export const FIELDS_AT = 6;
export const CRC_AT = RECORD_BYTES - 4;
export const FIELD_BYTES = CRC_AT - FIELDS_AT; // 118
const FORK_AT = FIELDS_AT + 64;

// The frequency offset: whole steps of the FM chip's tuning step (62.5 Hz on
// the D878UVII's RDA1846), the smallest multiple of it that is at least
// 10 Hz, at most 5000 Hz either way (services/frequency_offset.h).
export const TUNING_STEP_MILLI_HZ = 62500;
export const MIN_STEP_MILLI_HZ = 10000;
export const OFFSET_STEP_MILLI_HZ = Math.ceil(MIN_STEP_MILLI_HZ / TUNING_STEP_MILLI_HZ) * TUNING_STEP_MILLI_HZ;
export const OFFSET_MAX_HZ = 5000;
export const OFFSET_MAX_STEPS = Math.floor((OFFSET_MAX_HZ * 1000) / OFFSET_STEP_MILLI_HZ);

/// The known fields. kind: "choice" (0..names.length-1), "flag" (0 or 1),
/// "upTo" (0..max dB), "signed16" (little-endian, -limit..limit). Anything
/// else, or a field past the record's field bytes, is the firmware's
/// default. def: the default bytes this editor writes for a field it must
/// expose without setting it: bytes the decoder reads as the default.
export const FIELDS = [
	{ key: "homeTop", label: "Home screen: top line", at: FIELDS_AT + 0, kind: "choice", names: ["Talkgroup", "Zone", "Channel number", "None"], dflt: "Talkgroup" },
	{ key: "homeClock", label: "Home screen: clock", at: FIELDS_AT + 1, kind: "flag", names: ["Off", "On"], dflt: "On" },
	{ key: "homeBig", label: "Home screen: large name", at: FIELDS_AT + 2, kind: "choice", names: ["Channel", "Contact", "Zone"], dflt: "Channel" },
	{ key: "homeMiddle", label: "Home screen: middle row", at: FIELDS_AT + 3, kind: "choice", names: ["Frequency", "Talkgroup", "Signal"], dflt: "Frequency" },
	{ key: "homeBeside", label: "Home screen: next to the power", at: FIELDS_AT + 4, kind: "choice", names: ["Voltage", "Volume", "Signal", "None"], dflt: "Voltage" },
	{ key: "homeBottom", label: "Home screen: bottom row", at: FIELDS_AT + 5, kind: "choice", names: ["Details", "Last caller", "Position", "None"], dflt: "Details" },
	{ key: "menuHelp", label: "Menu help text", at: FIELDS_AT + 6, kind: "flag", names: ["Hidden", "Shown"], dflt: "Shown" },
	{ key: "upDown", label: "Up/Down on the home screen", at: FIELDS_AT + 7, kind: "choice", names: ["Zone", "Channel", "Off"], dflt: "Zone" },
	{ key: "dmrMicGain", label: "Microphone gain, DMR", at: FIELDS_AT + 8, kind: "upTo", max: 30, unit: "dB", dflt: "the codeplug's level" },
	{ key: "fmMicGain", label: "Microphone gain, FM", at: FIELDS_AT + 9, kind: "upTo", max: 24, unit: "dB", dflt: "the codeplug's level" },
	{ key: "frequencyOffset", label: "Frequency offset", at: FIELDS_AT + 10, kind: "signed16", limit: OFFSET_MAX_HZ, unit: "Hz", dflt: "the firmware's default" },
	// This fork's own fields, from field byte 64 on.
	{ key: "clockUtc", label: "Clock shows UTC", at: FORK_AT + 0, kind: "flag", names: ["Off", "On"], dflt: "Off", fork: true },
	{ key: "aprsReceive", label: "APRS receive", at: FORK_AT + 1, kind: "flag", names: ["Off", "On"], dflt: "On", fork: true },
	{ key: "aprsAudible", label: "APRS packets audible", at: FORK_AT + 2, kind: "flag", names: ["Off", "On"], dflt: "Off", fork: true },
	{ key: "mode", label: "Dedicated mode at start", at: FORK_AT + 3, kind: "choice", names: ["None", "APRS"], dflt: "None", fork: true },
];
for (const f of FIELDS) {
	f.size = f.kind === "signed16" ? 2 : 1;
	// 0x8000 (-32768) is out of every signed16 range; 0xFF out of every
	// one-byte field's (not so 0xFFFF, which is -1 Hz)
	f.def = f.kind === "signed16" ? [0x00, 0x80] : [0xff];
}
const FIELD = Object.fromEntries(FIELDS.map((f) => [f.key, f]));

// --- CRC-32 as zlib's (reflected, polynomial 0xEDB88320), DeltaMM's lib::crc32 ---

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

export function crc32(bytes, length = bytes.length, crc = 0) {
	crc = ~crc >>> 0;
	for (let i = 0; i < length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
	return ~crc >>> 0;
}

const le32 = (b, at) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;

// --- Reading ---

/// The value of field @p f in @p record holding @p length field bytes:
/// a number (choice index, 0/1, dB, Hz), or null for the firmware's default.
function fieldValue(record, length, f) {
	if (f.at + f.size > FIELDS_AT + length) return null;
	const b = record[f.at];
	switch (f.kind) {
		case "choice":
			return b < f.names.length ? b : null;
		case "flag":
			return b <= 1 ? b : null;
		case "upTo":
			return b <= f.max ? b : null;
		case "signed16": {
			const v = ((record[f.at + 1] << 8) | b) << 16 >> 16;
			return v >= -f.limit && v <= f.limit ? v : null;
		}
	}
	return null;
}

/// Why DeltaMM would not take @p record, or "" if it would: the firmware's
/// own check (decodePreferences).
export function recordProblem(record) {
	if (!MARK.every((x, i) => record[i] === x)) return "the mark is not DMMR";
	if (record[VERSION_AT] !== VERSION) return `format version ${record[VERSION_AT]}, not ${VERSION}`;
	if (record[LENGTH_AT] > FIELD_BYTES) return `${record[LENGTH_AT]} field bytes, more than fit`;
	if (crc32(record, CRC_AT) !== le32(record, CRC_AT)) return "the checksum does not match";
	return "";
}

/// What the 128 bytes at DMM_PREFS hold:
///   {state: "absent"}             all 0xFF, as on a radio DeltaMM never wrote it on
///   {state: "valid", length, values: {key: number | null}}
///   {state: "invalid", problem}   something DeltaMM ignores; shown, not overwritten
/// values: null is the firmware's default (field missing or out of range).
export function parseRecord(record) {
	if (!record || record.length !== RECORD_BYTES) throw new Error("the preferences record is 128 bytes");
	if (record.every((x) => x === 0xff)) return { state: "absent" };
	const problem = recordProblem(record);
	if (problem) return { state: "invalid", problem };
	const length = record[LENGTH_AT];
	const values = {};
	for (const f of FIELDS) values[f.key] = fieldValue(record, length, f);
	return { state: "valid", length, values };
}

/// Text of a field's value for the page: its name, "18 dB", "+1937.5 Hz", or
/// "default (...)" for null.
export function valueText(key, value) {
	const f = FIELD[key];
	if (value == null) return `default (${f.dflt})`;
	if (f.kind === "signed16") return offsetText(value);
	if (f.kind === "upTo") return `${value} ${f.unit}`;
	return f.names[value];
}

// --- The frequency offset ---

// Integer division rounding half away from zero, as FrequencyOffset does.
const divRound = (n, d) => (n < 0 ? -Math.floor((-n + Math.floor(d / 2)) / d) : Math.floor((n + Math.floor(d / 2)) / d));

/// The offset DeltaMM applies for @p hz (any number): the nearest whole step,
/// clamped to the range (FrequencyOffset::setHz). Returns {steps, milliHz
/// (applied exactly), hz (applied to the nearest hertz: what is stored),
/// clamped (the request was out of range)}.
export function roundOffset(hz) {
	const milli = Math.round(hz * 1000);
	const nearest = divRound(milli, OFFSET_STEP_MILLI_HZ);
	const steps = Math.max(-OFFSET_MAX_STEPS, Math.min(OFFSET_MAX_STEPS, nearest));
	const milliHz = steps * OFFSET_STEP_MILLI_HZ;
	return { steps, milliHz, hz: divRound(milliHz, 1000), clamped: nearest !== steps };
}

/// "+1937.5 Hz", "0 Hz", "-2000 Hz": the offset applied for stored @p hz, to
/// 0.1 Hz (FrequencyOffset::text).
export function offsetText(hz) {
	const { milliHz } = roundOffset(hz);
	const tenths = divRound(milliHz, 100);
	const whole = Math.trunc(tenths / 10), frac = Math.abs(tenths % 10);
	const sign = tenths > 0 ? "+" : tenths < 0 ? "-" : "";
	return `${sign}${Math.abs(whole)}${frac ? `.${frac}` : ""} Hz`;
}

// --- Writing ---

/// A copy of @p record (128 bytes; all 0xFF for none) with field @p key set
/// to @p value (a number as parseRecord gives, or null for the firmware's
/// default). Only the field's own bytes change, plus the length when the
/// field lies past it and the checksum. A record that is absent is created
/// with nothing in it but this field; one DeltaMM would not take is refused.
export function setField(record, key, value) {
	const f = FIELD[key];
	if (!f) throw new Error(`unknown DeltaMM setting ${key}`);
	const info = parseRecord(record);
	if (info.state === "invalid") throw new Error(`the DeltaMM settings record is not valid (${info.problem}); it is not changed`);
	const out = info.state === "absent" ? newRecord() : Uint8Array.from(record);
	const length = out[LENGTH_AT];
	const end = f.at + f.size - FIELDS_AT;
	if (value == null && end > length) return Uint8Array.from(record); // past the field bytes: already the default
	if (end > length) {
		// The bytes between the old end and this field come into use. Bytes
		// of no known field get 0xFF, the firmware's unused; a known field
		// keeps its bytes when they read as its default, else gets bytes
		// that do.
		const oldEnd = FIELDS_AT + length;
		for (let at = oldEnd; at < f.at; at++) if (!FIELDS.some((g) => at >= g.at && at < g.at + g.size)) out[at] = 0xff;
		for (const g of FIELDS) {
			if (g.at + g.size <= oldEnd || g.at + g.size > f.at) continue;
			if (fieldValue(out, end, g) != null) out.set(g.def, g.at);
		}
		out[LENGTH_AT] = end;
	}
	out.set(value == null ? f.def : encodeValue(f, value), f.at);
	return seal(out);
}

function encodeValue(f, value) {
	if (!Number.isInteger(value)) throw new Error(`${f.label}: not a whole number`);
	if (f.kind === "signed16") {
		if (value < -f.limit || value > f.limit) throw new Error(`${f.label}: ${-f.limit} to ${f.limit}`);
		return [value & 0xff, (value >> 8) & 0xff];
	}
	const max = f.kind === "upTo" ? f.max : f.kind === "flag" ? 1 : f.names.length - 1;
	if (value < 0 || value > max) throw new Error(`${f.label}: 0 to ${max}`);
	return [value];
}

/// A record holding @p values ({key: number | null}), set one by one with
/// setField from none; every field not named reads as the default.
export function makeRecord(values = {}) {
	let r = new Uint8Array(RECORD_BYTES).fill(0xff);
	for (const [key, v] of Object.entries(values)) r = setField(r, key, v);
	return r;
}

/// A record DeltaMM takes with no field in it: every setting its default.
export function newRecord() {
	const r = new Uint8Array(RECORD_BYTES).fill(0xff);
	r.set(MARK, 0);
	r[VERSION_AT] = VERSION;
	r[LENGTH_AT] = 0;
	return seal(r);
}

function seal(r) {
	const crc = crc32(r, CRC_AT);
	for (let i = 0; i < 4; i++) r[CRC_AT + i] = (crc >>> (8 * i)) & 0xff;
	return r;
}
