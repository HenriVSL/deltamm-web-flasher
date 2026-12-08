// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// Value codecs of the D878UVII codeplug (BCD numbers, names, tones) and the
// text forms the editor shows and parses, with their validation.

/// Big-endian packed BCD of @p digits digits; null if a nibble is not a digit.
export function getBcd(b, at, digits = 8) {
	let v = 0;
	for (let i = 0; i < digits / 2; i++) {
		const hi = b[at + i] >> 4, lo = b[at + i] & 15;
		if (hi > 9 || lo > 9) return null;
		v = v * 100 + hi * 10 + lo;
	}
	return v;
}

export function putBcd(b, at, value, digits = 8) {
	if (!Number.isInteger(value) || value < 0 || value >= 10 ** digits) throw new RangeError(`BCD value ${value} out of range`);
	for (let i = digits / 2 - 1; i >= 0; i--) {
		const two = value % 100;
		value = Math.floor(value / 100);
		b[at + i] = (Math.floor(two / 10) << 4) | (two % 10);
	}
}

/// Text of a fixed-size name field: up to the first NUL or 0xFF, Latin-1.
export function getName(b, at, length) {
	let s = "";
	for (let i = 0; i < length; i++) {
		const c = b[at + i];
		if (c === 0 || c === 0xff) break;
		s += String.fromCharCode(c);
	}
	return s;
}

/// Writes a name padded with NUL bytes (what QDMR and the CPS write).
export function putName(b, at, length, text) {
	for (let i = 0; i < length; i++) b[at + i] = i < text.length ? text.charCodeAt(i) & 0xff : 0;
}

/// Error text for a name, or null: printable ASCII up to @p length characters.
export function nameError(text, length = 16) {
	if (typeof text !== "string") return "Enter a name";
	if (text.length > length) return `At most ${length} characters`;
	if (!/^[\x20-\x7e]*$/.test(text)) return "Only plain ASCII letters, digits and symbols";
	return null;
}

// --- Frequencies (Hz in the model, 10 Hz steps in the codeplug) ---

/// The bands the editor accepts, in Hz: the D878UVII's 2 m and 70 cm ranges
/// and the 220-260 MHz range some variants receive.
export const BANDS = [
	[136e6, 174e6],
	[220e6, 260e6],
	[400e6, 480e6],
];

/// Parses "145.5", "145.500 MHz", "430500 kHz" to Hz; null if not a frequency.
export function parseFrequency(text) {
	if (typeof text === "number") text = String(text);
	const m = /^\s*(\d+)(?:\.(\d*))?\s*(MHz|kHz|Hz|M|k)?\s*$/i.exec(String(text ?? ""));
	if (!m) return null;
	const unit = (m[3] || "MHz").toLowerCase();
	const scale = unit.startsWith("m") ? 6 : unit.startsWith("k") ? 3 : 0;
	const frac = (m[2] || "").padEnd(scale, "0");
	if (frac.length > scale && /[1-9]/.test(frac.slice(scale))) return null; // below 1 Hz
	return Number(m[1]) * 10 ** scale + Number(frac.slice(0, scale) || 0);
}

/// "145.5000" style: MHz with at least four decimals, more when needed.
export function formatFrequency(hz) {
	if (hz == null) return "";
	const mhz = Math.floor(hz / 1e6);
	let frac = String(hz % 1e6).padStart(6, "0").replace(/0+$/, "");
	if (frac.length < 4) frac = frac.padEnd(4, "0");
	return `${mhz}.${frac}`;
}

export function frequencyError(hz) {
	if (hz == null) return "Enter a frequency in MHz, such as 145.500";
	if (hz % 10 !== 0) return "The radio stores frequencies in steps of 10 Hz";
	if (!BANDS.some(([lo, hi]) => hz >= lo && hz <= hi)) return "Outside the radio's bands (136-174, 220-260, 400-480 MHz)";
	return null;
}

// --- CTCSS and DCS ---

/// CTCSS tones by codeplug index, in 0.1 Hz; index 51 points to the
/// channel's own tone.
export const CTCSS = [625, 670, 693, 719, 744, 770, 797, 825, 854, 885, 915, 948, 974, 1000, 1035, 1072, 1109, 1148,
	1188, 1230, 1273, 1318, 1365, 1413, 1462, 1514, 1567, 1598, 1622, 1655, 1679, 1713, 1738, 1773, 1799, 1835, 1862,
	1899, 1928, 1966, 1995, 2035, 2065, 2107, 2181, 2257, 2291, 2336, 2418, 2503, 2541];
export const CUSTOM_CTCSS = 51;

/// A tone: null (none), {ctcss: tenths of Hz} or {dcs: binary code 0-511, inverted}.
export function toneText(t) {
	if (!t) return "";
	if (t.ctcss != null) return (t.ctcss / 10).toFixed(1);
	return `D${t.dcs.toString(8).padStart(3, "0")}${t.inverted ? "I" : "N"}`;
}

/// Parses "", "Off", "88.5", "88.5 Hz", "D023N", "D023I", "023", "i023" (QDMR); throws with a message.
export function parseTone(text) {
	const s = String(text ?? "").trim();
	if (s === "" || /^(off|none|-)$/i.test(s)) return null;
	let m = /^(\d{2,3}(?:\.\d)?)\s*(?:Hz)?$/i.exec(s);
	if (m) {
		const tenths = Math.round(Number(m[1]) * 10);
		if (tenths < 600 || tenths > 2600) throw new Error("CTCSS tones are 60.0-260.0 Hz");
		return { ctcss: tenths };
	}
	m = /^(?:D?([0-7]{1,3})([NI])?|([nNiI-])([0-7]{1,3}))$/i.exec(s);
	if (m) {
		const octal = m[1] ?? m[4];
		const flag = (m[2] ?? m[3] ?? "N").toUpperCase();
		return { dcs: parseInt(octal, 8), inverted: flag === "I" || flag === "-" };
	}
	throw new Error("Enter a CTCSS tone in Hz (88.5) or a DCS code (D023N, D023I)");
}

export const toneEqual = (a, b) =>
	(a == null && b == null) ||
	(a != null && b != null && a.ctcss === b.ctcss && a.dcs === b.dcs && !!a.inverted === !!b.inverted);

// --- DMR IDs ---

export const MAX_DMR_ID = 16777215;

export function dmrIdError(n) {
	if (!Number.isInteger(n) || n < 1 || n > MAX_DMR_ID) return `A DMR ID is 1-${MAX_DMR_ID}`;
	return null;
}

/// Parses a whole number; null if the text is not one.
export function parseInteger(text) {
	const s = String(text ?? "").trim();
	return /^\d+$/.test(s) ? Number(s) : null;
}

// --- Bitmaps (bit n of byte n/8, least significant first) ---

export const bit = (b, at, n) => ((b[at + (n >> 3)] >> (n & 7)) & 1) === 1;

export function putBit(b, at, n, on) {
	if (on) b[at + (n >> 3)] |= 1 << (n & 7);
	else b[at + (n >> 3)] &= ~(1 << (n & 7));
}
