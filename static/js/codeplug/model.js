// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// The editable model of a D878UVII codeplug, decoded from a CodeplugImage, and
// its encoding back into the same image by patching bytes in place: only the
// fields the editor knows are touched, and only when their value changed, so
// every other byte of the codeplug stays as the radio had it.
//
// Entries keep the slot (index) they had in the radio, so the radio's own
// references by index (APRS channels, hot keys, DeltaMM's preferences) keep
// pointing at the same entries. New entries take free slots; a deleted entry's
// bit in its bitmap is cleared. Only zones are renumbered, and only when the
// user reorders them: their order is the radio's zone order.
//
// Every entry holds its decoded values in _orig; an entry without _orig is
// new. The model is plain data (structuredClone-able) for undo.

import * as L from "./layout.js";
import {
	bit, CTCSS, CUSTOM_CTCSS, getBcd, getName, putBcd, putBit, putName, toneEqual,
} from "./fields.js";
import { parseRecord, setField } from "./dmm_prefs.js";

export class ModelError extends Error {}

export const MODES = ["FM", "DMR", "A+D", "D+A"]; // 0x08 bits 0-1
export const POWERS = ["Low", "Mid", "High", "Turbo"]; // 0x08 bits 2-3
export const CONTACT_TYPES = ["Private", "Group", "All"];

const le16 = (b, at) => b[at] | (b[at + 1] << 8);
const le32 = (b, at) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const put16 = (b, at, v) => {
	b[at] = v & 0xff;
	b[at + 1] = (v >>> 8) & 0xff;
};
const put32 = (b, at, v) => {
	for (let i = 0; i < 4; i++) b[at + i] = (v >>> (8 * i)) & 0xff;
};
const align16 = (n) => Math.ceil(n / 16) * 16;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- Field tables: key, decode from the record, encode into it ---

function decodeTone(kind, index, dcs, custom) {
	if (kind === 1) {
		if (index < CUSTOM_CTCSS) return { ctcss: CTCSS[index] };
		if (index === CUSTOM_CTCSS && custom) return { ctcss: custom };
	} else if (kind === 2) {
		return { dcs: dcs % 512, inverted: dcs >= 512 };
	}
	return null;
}

// Writes one side's tone: kind bits at 0x09 >> shift, index and DCS bytes.
function encodeTone(r, tone, shift, indexAt, dcsAt) {
	let kind = 0;
	if (tone?.ctcss != null) {
		kind = 1;
		const i = CTCSS.indexOf(tone.ctcss);
		if (i >= 0) r[indexAt] = i;
		else {
			r[indexAt] = CUSTOM_CTCSS;
			put16(r, 0x10, tone.ctcss);
		}
	} else if (tone?.dcs != null) {
		kind = 2;
		put16(r, dcsAt, tone.dcs + (tone.inverted ? 512 : 0));
	}
	r[0x09] = (r[0x09] & ~(3 << shift)) | (kind << shift);
}

const CHANNEL_FIELDS = [
	{ key: "name", get: (r) => getName(r, 0x23, 16), put: (r, v) => putName(r, 0x23, 16, v) },
	{
		// receive and transmit together: the transmit frequency is an offset and direction from receive
		key: "freq",
		keys: ["rxHz", "txHz"],
		get(r) {
			const rx = (getBcd(r, 0) ?? 0) * 10, off = (getBcd(r, 4) ?? 0) * 10, dir = r[8] >> 6;
			return { rxHz: rx, txHz: dir === 1 ? rx + off : dir === 2 ? rx - off : rx };
		},
		put(r, v) {
			putBcd(r, 0, v.rxHz / 10);
			const dir = v.txHz === v.rxHz ? 0 : v.txHz > v.rxHz ? 1 : 2;
			putBcd(r, 4, Math.abs(v.txHz - v.rxHz) / 10);
			r[8] = (r[8] & 0x3f) | (dir << 6);
		},
	},
	{ key: "mode", get: (r) => r[8] & 3, put: (r, v) => (r[8] = (r[8] & ~3) | v) },
	{ key: "power", get: (r) => (r[8] >> 2) & 3, put: (r, v) => (r[8] = (r[8] & ~0x0c) | (v << 2)) },
	{ key: "wide", get: (r) => (r[8] & 0x10) !== 0, put: (r, v) => (r[8] = v ? r[8] | 0x10 : r[8] & ~0x10) },
	{ key: "rxOnly", get: (r) => (r[9] & 0x20) !== 0, put: (r, v) => (r[9] = v ? r[9] | 0x20 : r[9] & ~0x20) },
	{
		key: "tones",
		keys: ["rxTone", "txTone"],
		get(r) {
			const custom = le16(r, 0x10);
			return {
				rxTone: decodeTone(r[9] & 3, r[0x0b], le16(r, 0x0e), custom),
				txTone: decodeTone((r[9] >> 2) & 3, r[0x0a], le16(r, 0x0c), custom),
			};
		},
		put(r, v, old) {
			encodeTone(r, v.txTone, 2, 0x0a, 0x0c);
			encodeTone(r, v.rxTone, 0, 0x0b, 0x0e);
			// Squelch on the tone when one is added, on carrier when it is gone (0x19 bits 4-6).
			const sq = (r[0x19] >> 4) & 7;
			if (v.rxTone && !old?.rxTone && sq === 0) r[0x19] = (r[0x19] & 0x8f) | (1 << 4);
			if (!v.rxTone && old?.rxTone && sq !== 0 && sq !== 2) r[0x19] &= 0x8f;
		},
		equal: (a, b) => toneEqual(a.rxTone, b.rxTone) && toneEqual(a.txTone, b.txTone),
	},
	{ key: "colorCode", get: (r) => r[0x20] & 0x0f, put: (r, v) => (r[0x20] = (r[0x20] & 0xf0) | v) },
	{ key: "timeSlot", get: (r) => ((r[0x21] & 1) ? 2 : 1), put: (r, v) => (r[0x21] = (r[0x21] & ~1) | (v === 2 ? 1 : 0)) },
	{ key: "contact", get: (r) => le32(r, 0x14), put: (r, v) => put32(r, 0x14, v) },
	{ key: "radioId", get: (r) => r[0x18], put: (r, v) => (r[0x18] = v) },
	{ key: "scanList", get: (r) => (r[0x1b] === 0xff ? null : r[0x1b]), put: (r, v) => (r[0x1b] = v ?? 0xff) },
	{ key: "groupList", get: (r) => (r[0x1c] === 0xff ? null : r[0x1c]), put: (r, v) => (r[0x1c] = v ?? 0xff) },
	// 0x34 bit 2 excludes the channel from roaming
	{ key: "roaming", get: (r) => (r[0x34] & 4) === 0, put: (r, v) => (r[0x34] = v ? r[0x34] & ~4 : r[0x34] | 4) },
];

const CONTACT_FIELDS = [
	{ key: "name", get: (r) => getName(r, 0x01, 16), put: (r, v) => putName(r, 0x01, 16, v) },
	{ key: "type", get: (r) => r[0], put: (r, v) => (r[0] = v) },
	{ key: "number", get: (r) => getBcd(r, 0x23) ?? 0, put: (r, v) => putBcd(r, 0x23, v) },
];

const RADIO_ID_FIELDS = [
	{ key: "number", get: (r) => getBcd(r, 0) ?? 0, put: (r, v) => putBcd(r, 0, v) },
	{ key: "name", get: (r) => getName(r, 5, 16), put: (r, v) => putName(r, 5, 16, v) },
];

const GROUP_LIST_FIELDS = [
	{ key: "name", get: (r) => getName(r, 0x100, 16), put: (r, v) => putName(r, 0x100, 16, v) },
	{
		key: "members",
		get(r) {
			const out = [];
			for (let i = 0; i < L.MAX_GROUP_MEMBERS; i++) {
				const c = le32(r, i * 4);
				if (c !== 0xffffffff) out.push(c);
			}
			return out;
		},
		put(r, v) {
			for (let i = 0; i < L.MAX_GROUP_MEMBERS; i++) put32(r, i * 4, i < v.length ? v[i] : 0xffffffff);
		},
	},
];

// A scan list's priority channels: 0xFFFF none, 0 the selected channel, else channel + 1.
const priorityGet = (r, at) => {
	const v = le16(r, at);
	return v === 0xffff ? null : v === 0 ? "selected" : v - 1;
};
const priorityPut = (r, at, v) => put16(r, at, v == null ? 0xffff : v === "selected" ? 0 : v + 1);

const SCAN_LIST_FIELDS = [
	{ key: "name", get: (r) => getName(r, 0x0f, 16), put: (r, v) => putName(r, 0x0f, 16, v) },
	{
		key: "members",
		get(r) {
			const out = [];
			for (let i = 0; i < L.MAX_SCAN_MEMBERS; i++) {
				const c = le16(r, 0x20 + i * 2);
				if (c !== 0xffff) out.push(c);
			}
			return out;
		},
		put(r, v) {
			for (let i = 0; i < L.MAX_SCAN_MEMBERS; i++) put16(r, 0x20 + i * 2, i < v.length ? v[i] : 0xffff);
		},
	},
	{
		// shown, not edited; cleared when the channel goes away (0x01 says which are on)
		key: "priority",
		keys: ["primary", "secondary"],
		get: (r) => ({ primary: priorityGet(r, 2), secondary: priorityGet(r, 4) }),
		put(r, v) {
			priorityPut(r, 2, v.primary);
			priorityPut(r, 4, v.secondary);
			r[1] = (v.primary != null ? 1 : 0) | (v.secondary != null ? 2 : 0);
		},
	},
];

const ROAMING_CHANNEL_FIELDS = [
	{ key: "name", get: (r) => getName(r, 0x0a, 16), put: (r, v) => putName(r, 0x0a, 16, v) },
	{ key: "rxHz", get: (r) => (getBcd(r, 0) ?? 0) * 10, put: (r, v) => putBcd(r, 0, v / 10) },
	{ key: "txHz", get: (r) => (getBcd(r, 4) ?? 0) * 10, put: (r, v) => putBcd(r, 4, v / 10) },
	// 0-15, or null: the channel's own colour code (stored as 16)
	{ key: "colorCode", get: (r) => (r[8] <= 15 ? r[8] : null), put: (r, v) => (r[8] = v ?? 16) },
	{ key: "timeSlot", get: (r) => (r[9] === 1 ? 2 : 1), put: (r, v) => (r[9] = v === 2 ? 1 : 0) },
];

const ROAMING_ZONE_FIELDS = [
	{ key: "name", get: (r) => getName(r, 0x40, 16), put: (r, v) => putName(r, 0x40, 16, v) },
	{
		key: "members",
		get(r) {
			const out = [];
			for (let i = 0; i < L.MAX_ROAMING_MEMBERS; i++) if (r[i] !== 0xff) out.push(r[i]);
			return out;
		},
		put(r, v) {
			for (let i = 0; i < L.MAX_ROAMING_MEMBERS; i++) r[i] = i < v.length ? v[i] : 0xff;
		},
	},
];

// Values of a field table read into an object; combined fields spread their keys.
function readFields(fields, r) {
	const out = {};
	for (const f of fields) {
		const v = f.get(r);
		if (f.keys) Object.assign(out, v);
		else out[f.key] = v;
	}
	return out;
}

function fieldValue(f, obj) {
	return f.keys ? Object.fromEntries(f.keys.map((k) => [k, obj[k]])) : obj[f.key];
}

/// Writes the fields of @p obj that differ from @p orig (all of them when
/// orig is null) into record bytes @p r. Returns true if any was written.
function writeFields(fields, r, obj, orig) {
	let wrote = false;
	for (const f of fields) {
		const v = fieldValue(f, obj);
		const o = orig ? fieldValue(f, orig) : undefined;
		if (orig && (f.equal ? f.equal(v, o) : same(v, o))) continue;
		f.put(r, v, o);
		wrote = true;
	}
	return wrote;
}

// --- Kinds of entries kept in slots ---

const KINDS = {
	radioIds: {
		max: L.MAX_RADIO_IDS, bitmap: L.RADIO_ID_BITMAP, bytes: L.RADIO_ID_BYTES,
		address: (i) => L.RADIO_IDS + i * L.RADIO_ID_BYTES, fields: RADIO_ID_FIELDS,
		blank: (r) => r.fill(0),
	},
	channels: {
		max: L.MAX_CHANNELS, bitmap: L.CHANNEL_BITMAP, bytes: L.CHANNEL_BYTES,
		address: L.channelAddress, fields: CHANNEL_FIELDS,
		// as QDMR starts a channel: all zero, no scan list, no group list
		blank: (r) => {
			r.fill(0);
			r[0x1b] = 0xff;
			r[0x1c] = 0xff;
		},
	},
	contacts: {
		max: L.MAX_CONTACTS, bitmap: L.CONTACT_BITMAP, inverted: true, bytes: L.CONTACT_BYTES,
		address: L.contactAddress, fields: CONTACT_FIELDS,
		blank: (r) => r.fill(0),
	},
	groupLists: {
		max: L.MAX_GROUP_LISTS, bitmap: L.GROUP_LIST_BITMAP, bytes: L.GROUP_LIST_BYTES,
		address: (i) => L.GROUP_LISTS + i * L.GROUP_LIST_STRIDE, fields: GROUP_LIST_FIELDS,
		blank: (r) => {
			r.fill(0);
			r.fill(0xff, 0, L.MAX_GROUP_MEMBERS * 4);
		},
	},
	scanLists: {
		max: L.MAX_SCAN_LISTS, bitmap: L.SCAN_LIST_BITMAP, bytes: L.SCAN_LIST_BYTES,
		address: L.scanListAddress, fields: SCAN_LIST_FIELDS,
		// QDMR's defaults: no priority channels, look back 150/250 s, drop out and dwell 290 s (in 10 s)
		blank: (r) => {
			r.fill(0);
			put16(r, 2, 0xffff);
			put16(r, 4, 0xffff);
			put16(r, 6, 15);
			put16(r, 8, 25);
			put16(r, 0x0a, 29);
			put16(r, 0x0c, 29);
			r.fill(0xff, 0x20, 0x20 + L.MAX_SCAN_MEMBERS * 2);
		},
	},
	roamingChannels: {
		max: L.MAX_ROAMING_CHANNELS, bitmap: L.ROAMING_CHANNEL_BITMAP, bytes: L.ROAMING_CHANNEL_BYTES,
		address: (i) => L.ROAMING_CHANNELS + i * L.ROAMING_CHANNEL_BYTES, fields: ROAMING_CHANNEL_FIELDS,
		blank: (r) => r.fill(0),
	},
	roamingZones: {
		max: L.MAX_ROAMING_ZONES, bitmap: L.ROAMING_ZONE_BITMAP, bytes: L.ROAMING_ZONE_BYTES,
		address: (i) => L.ROAMING_ZONES + i * L.ROAMING_ZONE_BYTES, fields: ROAMING_ZONE_FIELDS,
		blank: (r) => {
			r.fill(0);
			r.fill(0xff, 0, L.MAX_ROAMING_MEMBERS);
		},
	},
};
export const SLOT_KINDS = Object.keys(KINDS);
export const maxOf = (kind) => (kind === "zones" ? L.MAX_ZONES : KINDS[kind].max);

/// Slots marked in use in a bitmap of @p image.
export function usedSlots(image, kind) {
	const k = kind === "zones" ? { max: L.MAX_ZONES, bitmap: L.ZONE_BITMAP } : KINDS[kind];
	const bytes = image.get(k.bitmap, Math.ceil(k.max / 8));
	const out = [];
	for (let i = 0; i < k.max; i++) if (bit(bytes, 0, i) !== !!k.inverted) out.push(i);
	return out;
}

// --- Decoding ---

/// The model of the codeplug in @p image. Throws if a part it needs was not read.
export function decode(image) {
	const m = { meta: { ...image.meta }, origSlots: {}, contactOrder: null };
	for (const kind of SLOT_KINDS) {
		const k = KINDS[kind];
		const slots = usedSlots(image, kind);
		m.origSlots[kind] = slots;
		m[kind] = slots.map((slot) => {
			const v = readFields(k.fields, image.get(k.address(slot), k.bytes));
			return { slot, ...v, _orig: structuredClone(v) };
		});
	}
	decodeZones(image, m);
	decodeContactOrder(image, m);
	decodeSettings(image, m);
	decodeDmmPrefs(image, m);
	return m;
}

function decodeZones(image, m) {
	const slots = usedSlots(image, "zones");
	const hidden = image.get(L.HIDDEN_ZONE_BITMAP, 32);
	m.origSlots.zones = slots;
	m.zones = slots.map((slot) => {
		const list = image.get(L.ZONE_CHANNELS + slot * L.ZONE_CHANNELS_STRIDE, L.MAX_ZONE_MEMBERS * 2);
		const members = [];
		for (let i = 0; i < L.MAX_ZONE_MEMBERS; i++) {
			const c = le16(list, i * 2);
			if (c !== 0xffff) members.push(c);
		}
		const v = {
			name: getName(image.get(L.ZONE_NAMES + slot * L.ZONE_NAME_STRIDE, 16), 0, 16),
			members,
			hidden: bit(hidden, 0, slot),
		};
		return { id: `z${slot}`, slot, ...v, _orig: structuredClone(v) };
	});
}

// The contact index list: the in-use contacts' indices, in the order the
// radio lists them. Kept when it matches the bitmap.
function decodeContactOrder(image, m) {
	const slots = m.origSlots.contacts;
	if (!slots.length || !image.has(L.CONTACT_INDEX, slots.length * 4)) return;
	const b = image.get(L.CONTACT_INDEX, slots.length * 4);
	const order = [];
	for (let i = 0; i < slots.length; i++) order.push(le32(b, i * 4));
	const sorted = [...order].sort((a, c) => a - c);
	if (sorted.every((v, i) => v === slots[i])) m.contactOrder = order;
}

function decodeSettings(image, m) {
	const s = image.get(L.SETTINGS, 0x100);
	const boot = image.get(L.BOOT_SETTINGS, 0x20);
	const pid = image.get(L.PRIMARY_ID, 0x20);
	const aprs = image.get(L.APRS_SETTINGS + 0x40, 16);
	const zoneId = (slot) => m.zones.find((z) => z.slot === slot)?.id ?? null;
	const v = {
		zoneA: zoneId(s[0x1f]),
		zoneB: zoneId(s[0x20]),
		roamingZone: s[0xdc] < L.MAX_ROAMING_ZONES ? s[0xdc] : null,
		autoRoam: s[0xe7] === 1,
		intro1: getName(boot, 0, 16),
		intro2: getName(boot, 0x10, 16),
		primaryNumber: getBcd(pid, 0) ?? 0,
		primaryName: getName(pid, 5, 16),
		aprsChannels: Array.from({ length: 8 }, (_, i) => le16(aprs, i * 2)),
	};
	m.settings = { ...v, _orig: structuredClone(v) };
}

// DeltaMM's preferences record (dmm_prefs.js). state: "unread" (an image
// without its rows, such as an older image file), "absent", "valid" or
// "invalid"; values: every known field as the record holds it (null: the
// firmware's default). Only the frequency offset is edited (offsetHz, null
// for the default). replace: an invalid record is to be replaced (the user
// asked for it), with nothing but offsetHz in it.
function decodeDmmPrefs(image, m) {
	const info = image.has(L.DMM_PREFS, L.DMM_PREFS_BYTES) ? parseRecord(image.get(L.DMM_PREFS, L.DMM_PREFS_BYTES)) : { state: "unread" };
	const offsetHz = info.state === "valid" ? info.values.frequencyOffset : null;
	m.dmmPrefs = { ...info, offsetHz, replace: false, _orig: { offsetHz, replace: false } };
}

/// True if the DeltaMM settings were edited.
export const dmmPrefsChanged = (m) => !!m.dmmPrefs && (m.dmmPrefs.offsetHz !== m.dmmPrefs._orig.offsetHz || m.dmmPrefs.replace);

/// Takes the DeltaMM settings edits of model @p from over to model @p to
/// (decoded from another image: a file laid over the radio's codeplug).
export function carryDmmPrefs(from, to) {
	if (!dmmPrefsChanged(from)) return;
	to.dmmPrefs.offsetHz = from.dmmPrefs.offsetHz;
	to.dmmPrefs.replace = from.dmmPrefs.replace && to.dmmPrefs.state === "invalid";
}

// --- Editing helpers (used by the page and by the YAML import) ---

/// A channel holds one tone off the CTCSS list, shared by receive and
/// transmit: an error text if both need one and they differ, else null.
export function toneConflict(rx, tx) {
	const custom = (t) => t?.ctcss != null && !CTCSS.includes(t.ctcss);
	if (custom(rx) && custom(tx) && rx.ctcss !== tx.ctcss) {
		return "receive and transmit can't both use different tones that are not on the CTCSS list";
	}
	return null;
}

/// A free slot for a new entry: after the highest one in use, else the first free.
export function freeSlot(m, kind) {
	const used = new Set(m[kind].map((e) => e.slot));
	const max = maxOf(kind);
	const top = used.size ? Math.max(...used) + 1 : 0;
	for (let i = top; i < max; i++) if (!used.has(i)) return i;
	for (let i = 0; i < max; i++) if (!used.has(i)) return i;
	return null;
}

export function defaults(kind) {
	switch (kind) {
		case "channels":
			return { name: "", rxHz: 145500000, txHz: 145500000, mode: 0, power: 2, wide: true, rxOnly: false,
				rxTone: null, txTone: null, colorCode: 1, timeSlot: 1, contact: 0, radioId: 0, scanList: null,
				groupList: null, roaming: true };
		case "contacts":
			return { name: "", type: 1, number: 1 };
		case "radioIds":
			return { name: "", number: 1 };
		case "groupLists":
		case "roamingZones":
			return { name: "", members: [] };
		case "scanLists":
			return { name: "", members: [], primary: null, secondary: null };
		case "roamingChannels":
			return { name: "", rxHz: 439000000, txHz: 431400000, colorCode: null, timeSlot: 1 };
		case "zones":
			return { name: "", members: [], hidden: false };
	}
	throw new ModelError(`unknown kind ${kind}`);
}

let nextZone = 1;

/// Adds an entry; @p base: the slot of an entry whose other bytes it copies.
export function addEntry(m, kind, values = {}, base = null) {
	if (kind === "zones") {
		if (m.zones.length >= L.MAX_ZONES) throw new ModelError("The radio holds at most 250 zones");
		let id;
		do id = `n${nextZone++}`;
		while (m.zones.some((z) => z.id === id));
		const z = { id, slot: null, ...defaults(kind), ...values };
		m.zones.push(z);
		return z;
	}
	const slot = values.slot ?? freeSlot(m, kind);
	if (slot == null) throw new ModelError(`No free slot left (the radio holds ${maxOf(kind)})`);
	const e = { slot, ...defaults(kind), ...values };
	delete e._orig;
	if (base != null) e._base = base;
	m[kind].push(e);
	m[kind].sort((a, b) => a.slot - b.slot);
	return e;
}

/// Who refers to an entry: texts for the page; empty if nothing does.
export function usersOf(m, kind, slot) {
	const out = [];
	const named = (c) => `channel ${c.slot + 1} ${c.name}`.trim();
	if (kind === "contacts") {
		for (const c of m.channels) if (c.mode !== 0 && c.contact === slot) out.push(named(c));
	} else if (kind === "radioIds") {
		for (const c of m.channels) if (c.mode !== 0 && c.radioId === slot) out.push(named(c));
	}
	return out;
}

/// Deletes an entry and what refers to it in lists. Throws if a channel
/// still needs it (contacts, radio IDs).
export function deleteEntry(m, kind, entry) {
	if (kind === "contacts" || kind === "radioIds") {
		const users = usersOf(m, kind, entry.slot);
		if (users.length) {
			throw new ModelError(`Still used by ${users.slice(0, 3).join(", ")}${users.length > 3 ? ` and ${users.length - 3} more` : ""}`);
		}
	}
	m[kind] = m[kind].filter((e) => e !== entry);
	const slot = entry.slot;
	if (kind === "channels") {
		for (const z of m.zones) z.members = z.members.filter((c) => c !== slot);
		for (const s of m.scanLists) {
			s.members = s.members.filter((c) => c !== slot);
			if (s.primary === slot) s.primary = null;
			if (s.secondary === slot) s.secondary = null;
		}
		m.settings.aprsChannels = m.settings.aprsChannels.map((c) => (c === slot ? L.APRS_CURRENT_CHANNEL : c));
	} else if (kind === "contacts") {
		for (const g of m.groupLists) g.members = g.members.filter((c) => c !== slot);
	} else if (kind === "groupLists") {
		for (const c of m.channels) if (c.groupList === slot) c.groupList = null;
	} else if (kind === "scanLists") {
		for (const c of m.channels) if (c.scanList === slot) c.scanList = null;
	} else if (kind === "roamingChannels") {
		for (const z of m.roamingZones) z.members = z.members.filter((c) => c !== slot);
	} else if (kind === "roamingZones") {
		if (m.settings.roamingZone === slot) m.settings.roamingZone = m.roamingZones[0]?.slot ?? null;
	} else if (kind === "zones") {
		if (m.settings.zoneA === entry.id) m.settings.zoneA = m.zones[0]?.id ?? null;
		if (m.settings.zoneB === entry.id) m.settings.zoneB = m.zones[0]?.id ?? null;
	}
}

// --- Encoding ---

/// Patches @p image (a copy of the image the model came from) with the
/// model; the model is not changed. @p force rebuilds the contact tables even
/// if no contact changed (an image merged over another radio's). Returns the image.
export function encode(m, image, { force = false } = {}) {
	for (const kind of SLOT_KINDS) encodeKind(m, image, kind);
	const zones = encodeZones(m, image);
	encodeContactTables(m, image, force);
	encodeSettings(m, image, zones);
	encodeDmmPrefs(m, image);
	return image;
}

function encodeKind(m, image, kind) {
	const k = KINDS[kind];
	const bitmapBytes = Math.ceil(k.max / 8);
	const bitmap = image.get(k.bitmap, bitmapBytes);
	const before = bitmap.slice();
	const current = new Set(m[kind].map((e) => e.slot));
	for (const slot of m.origSlots[kind]) if (!current.has(slot)) putBit(bitmap, 0, slot, !!k.inverted);
	for (const e of m[kind]) {
		const at = k.address(e.slot);
		let r;
		if (e._orig) {
			r = image.get(at, k.bytes);
			if (!writeFields(k.fields, r, e, e._orig)) continue;
		} else {
			// a new entry: blank bytes, or a copy of the entry it was made from
			placeNew(image, kind, e.slot);
			r = new Uint8Array(k.bytes);
			if (e._base != null && image.has(k.address(e._base), k.bytes)) r = image.get(k.address(e._base), k.bytes);
			else k.blank(r);
			writeFields(k.fields, r, e, null);
			if (kind === "channels") encodeNewExtension(image, e);
			putBit(bitmap, 0, e.slot, !k.inverted);
		}
		image.set(at, r);
		if (kind === "channels" && e._orig && e.colorCode !== e._orig.colorCode) {
			// the extension holds the transmit colour code, kept equal to the channel's
			const ext = at + L.CHANNEL_EXT_OFFSET;
			if (image.has(ext + 3, 1)) image.set(ext + 3, Uint8Array.of(e.colorCode));
		}
	}
	if (!same(Array.from(before), Array.from(bitmap))) image.set(k.bitmap, bitmap);
}

// Rows for a new entry where nothing was read: contacts take their group of
// four (zeros, as QDMR writes them), the others their own record.
function placeNew(image, kind, slot) {
	const k = KINDS[kind];
	if (kind === "contacts") image.create(L.contactGroupAddress(slot), L.CONTACT_GROUP_BYTES, 0);
	else image.create(k.address(slot), k.bytes, 0);
}

function encodeNewExtension(image, e) {
	const ext = L.channelAddress(e.slot) + L.CHANNEL_EXT_OFFSET;
	image.create(ext, L.CHANNEL_BYTES, 0);
	let r = new Uint8Array(L.CHANNEL_BYTES);
	const from = e._base != null ? L.channelAddress(e._base) + L.CHANNEL_EXT_OFFSET : null;
	if (from != null && image.has(from, L.CHANNEL_BYTES)) r = image.get(from, L.CHANNEL_BYTES);
	r[3] = e.colorCode;
	image.set(ext, r);
}

/// Zones keep their slots unless their order changed; then they are
/// renumbered in list order. Returns {map: old slot -> new slot, target:
/// the new slot of each zone in list order}.
function encodeZones(m, image) {
	const orig = m.origSlots.zones;
	const kept = m.zones.filter((z) => z.slot != null).map((z) => z.slot);
	const inOrder = kept.every((s, i) => i === 0 || s > kept[i - 1]);
	const firstNew = m.zones.findIndex((z) => z.slot == null);
	const newAtEnd = firstNew < 0 || m.zones.slice(firstNew).every((z) => z.slot == null);
	const top = kept.length ? Math.max(...kept) + 1 : 0;
	const newCount = m.zones.length - kept.length;
	let target;
	if (inOrder && newAtEnd && top + newCount <= L.MAX_ZONES) {
		let next = top;
		target = m.zones.map((z) => (z.slot != null ? z.slot : next++));
	} else {
		target = m.zones.map((_, i) => i);
	}
	const map = new Map();
	m.zones.forEach((z, i) => z.slot != null && map.set(z.slot, target[i]));
	const moved = m.zones.some((z, i) => z.slot !== target[i]);

	const bitmap = image.get(L.ZONE_BITMAP, 32);
	const hidden = image.get(L.HIDDEN_ZONE_BITMAP, 32);
	const bitsBefore = Array.from(bitmap).concat(Array.from(hidden));
	const selections = image.get(L.ZONE_SELECTIONS, 0x400);
	const selBefore = selections.slice();
	for (const s of orig) {
		putBit(bitmap, 0, s, false);
		putBit(hidden, 0, s, false); // a slot left empty keeps no hidden flag
	}
	m.zones.forEach((z, i) => {
		const slot = target[i];
		putBit(bitmap, 0, slot, true);
		const nameAt = L.ZONE_NAMES + slot * L.ZONE_NAME_STRIDE;
		const listAt = L.ZONE_CHANNELS + slot * L.ZONE_CHANNELS_STRIDE;
		const fresh = z.slot !== slot || !z._orig;
		if (fresh) {
			image.create(nameAt, L.ZONE_NAME_STRIDE, 0);
			image.create(listAt, L.ZONE_CHANNELS_STRIDE, 0xff);
		}
		if (fresh || z.name !== z._orig.name) {
			const r = image.get(nameAt, 16);
			putName(r, 0, 16, z.name);
			image.set(nameAt, r);
		}
		if (fresh || !same(z.members, z._orig.members)) {
			const r = new Uint8Array(L.MAX_ZONE_MEMBERS * 2).fill(0xff);
			z.members.slice(0, L.MAX_ZONE_MEMBERS).forEach((c, j) => put16(r, j * 2, c));
			image.set(listAt, r);
		}
		putBit(hidden, 0, slot, z.hidden);
	});
	if (moved) {
		// each zone takes its remembered channel per side along
		const sel = new Uint8Array(0x400).fill(0xff);
		m.zones.forEach((z, i) => {
			if (z.slot == null) return;
			for (const side of [0, L.ZONE_SELECTION_B]) {
				sel[side + target[i] * 2] = selBefore[side + z.slot * 2];
				sel[side + target[i] * 2 + 1] = selBefore[side + z.slot * 2 + 1];
			}
		});
		// slots no zone uses keep their bytes
		for (let s = 0; s < 256; s++) {
			if (target.includes(s)) continue;
			for (const side of [0, L.ZONE_SELECTION_B]) {
				sel[side + s * 2] = selBefore[side + s * 2];
				sel[side + s * 2 + 1] = selBefore[side + s * 2 + 1];
			}
		}
		selections.set(sel);
	}
	if (!same(bitsBefore, Array.from(bitmap).concat(Array.from(hidden)))) {
		image.set(L.ZONE_BITMAP, bitmap);
		image.set(L.HIDDEN_ZONE_BITMAP, hidden);
	}
	if (!same(Array.from(selBefore), Array.from(selections))) image.set(L.ZONE_SELECTIONS, selections);
	return { map, target };
}

/// The index list and the sorted ID table, rebuilt when contacts were added,
/// removed or renumbered. The rest of each table up to what was read
/// becomes 0xFF, so no stale entry stays behind.
function encodeContactTables(m, image, force = false) {
	const orig = m.origSlots.contacts;
	const unchanged =
		m.contacts.length === orig.length &&
		m.contacts.every((c) => c._orig && orig.includes(c.slot) && c.number === c._orig.number && c.type === c._orig.type);
	if (unchanged && !force) return;

	// Index list: the old order, without removed contacts, new ones at the end.
	const slots = new Set(m.contacts.map((c) => c.slot));
	const order = (m.contactOrder ?? m.origSlots.contacts).filter((s) => slots.has(s));
	for (const c of m.contacts) if (!order.includes(c.slot)) order.push(c.slot);
	const index = new Uint8Array(align16(order.length * 4)).fill(0xff);
	order.forEach((s, i) => put32(index, i * 4, s));
	writeTable(image, L.CONTACT_INDEX, L.MAX_CONTACTS * 4, index);

	// ID table: sorted by BCD ID, the talkgroup flag in bit 0; then one free entry.
	const entries = m.contacts
		.map((c) => ({ key: bcdKey(c.number) * 2 + (c.type === 1 ? 1 : 0), slot: c.slot }))
		.sort((a, b) => a.key - b.key || a.slot - b.slot);
	const ids = new Uint8Array(align16((entries.length + 1) * L.CONTACT_ID_BYTES)).fill(0xff);
	entries.forEach((e, i) => {
		put32(ids, i * 8, e.key >>> 0);
		put32(ids, i * 8 + 4, e.slot);
	});
	writeTable(image, L.CONTACT_IDS, (L.MAX_CONTACTS + 1) * L.CONTACT_ID_BYTES, ids);
}

// The number as BCD digits in a 32-bit value (sorts like the number).
function bcdKey(n) {
	let key = 0;
	for (let shift = 0; shift < 32; shift += 4, n = Math.floor(n / 10)) key += (n % 10) * 2 ** shift;
	return key;
}

// Writes @p data at the start of a table region and 0xFF over the rows of
// the region past it that the image holds.
function writeTable(image, start, regionBytes, data) {
	image.create(start, data.length, 0xff);
	image.set(start, data);
	for (const a of image.addresses()) {
		if (a < start + data.length || a >= start + regionBytes) continue;
		image.set(a, new Uint8Array(16).fill(0xff));
	}
}

function encodeSettings(m, image, { map: zoneMap, target }) {
	const s = m.settings, o = s._orig;
	const settings = image.get(L.SETTINGS, 0x100);
	const before = settings.slice();
	const slotOf = (id) => {
		const i = m.zones.findIndex((z) => z.id === id);
		return i < 0 ? null : target[i];
	};
	// Zone numbers elsewhere in the settings follow their zones: priority
	// zones (0x6F, 0x70; 0xFF none) and the zones shown at power-on (0xD8, 0xD9).
	const remap = (v, none) => (zoneMap.has(v) ? zoneMap.get(v) : none ?? (target.length ? target[0] : 0));
	const zonesChanged = [...zoneMap].some(([a, b]) => a !== b) || m.origSlots.zones.some((z) => !zoneMap.has(z));
	if (zonesChanged) {
		for (const at of [0x6f, 0x70]) if (settings[at] !== 0xff) settings[at] = remap(settings[at], 0xff);
		for (const at of [0xd8, 0xd9]) settings[at] = remap(settings[at]);
	}
	for (const [key, at] of [["zoneA", 0x1f], ["zoneB", 0x20]]) {
		const slot = slotOf(s[key]);
		if (s[key] !== o[key] || zonesChanged) settings[at] = slot ?? (target.length ? target[0] : 0);
	}
	if (s.roamingZone !== o.roamingZone) settings[0xdc] = s.roamingZone ?? 0;
	if (s.autoRoam !== o.autoRoam) settings[0xe7] = s.autoRoam ? 1 : 0;
	if (!same(Array.from(before), Array.from(settings))) image.set(L.SETTINGS, settings);

	if (s.intro1 !== o.intro1 || s.intro2 !== o.intro2) {
		const boot = image.get(L.BOOT_SETTINGS, 0x20);
		if (s.intro1 !== o.intro1) putName(boot, 0, 16, s.intro1);
		if (s.intro2 !== o.intro2) putName(boot, 0x10, 16, s.intro2);
		image.set(L.BOOT_SETTINGS, boot);
	}
	if (s.primaryNumber !== o.primaryNumber || s.primaryName !== o.primaryName) {
		const pid = image.get(L.PRIMARY_ID, 0x20);
		if (s.primaryNumber !== o.primaryNumber) putBcd(pid, 0, s.primaryNumber);
		if (s.primaryName !== o.primaryName) putName(pid, 5, 16, s.primaryName);
		image.set(L.PRIMARY_ID, pid);
	}
	if (!same(s.aprsChannels, o.aprsChannels)) {
		const aprs = image.get(L.APRS_SETTINGS + 0x40, 16);
		s.aprsChannels.forEach((c, i) => put16(aprs, i * 2, c));
		image.set(L.APRS_SETTINGS + 0x40, aprs);
	}
}

// Only the record's frequency offset bytes (and its length and checksum)
// change; a record that is not there yet is created with nothing else in it.
function encodeDmmPrefs(m, image) {
	if (!dmmPrefsChanged(m)) return;
	const p = m.dmmPrefs;
	if (!image.has(L.DMM_PREFS, L.DMM_PREFS_BYTES)) {
		throw new ModelError("the DeltaMM settings record was not read: read the radio to change DeltaMM settings");
	}
	const before = p.replace ? new Uint8Array(L.DMM_PREFS_BYTES).fill(0xff) : image.get(L.DMM_PREFS, L.DMM_PREFS_BYTES);
	try {
		image.set(L.DMM_PREFS, setField(before, "frequencyOffset", p.offsetHz));
	} catch (e) {
		throw new ModelError(e.message);
	}
}

/// What changed since the codeplug was read, per kind: {added, changed, removed}.
export function changes(m) {
	const out = {};
	for (const kind of [...SLOT_KINDS, "zones"]) {
		const list = m[kind];
		const ids = new Set(list.map((e) => e.slot).filter((s) => s != null));
		const added = list.filter((e) => !e._orig).length;
		const removed = m.origSlots[kind].filter((s) => !ids.has(s) || list.find((e) => e.slot === s && !e._orig)).length;
		let changed = 0;
		for (const e of list) {
			if (!e._orig) continue;
			const now = { ...e };
			for (const k of ["_orig", "slot", "id", "_base"]) delete now[k];
			if (!same(now, e._orig)) changed++;
		}
		if (kind === "zones") {
			const kept = list.filter((z) => z.slot != null).map((z) => z.slot);
			if (kept.some((s, i) => i > 0 && s < kept[i - 1])) changed += 1;
		}
		out[kind] = { added, changed, removed };
	}
	const s = { ...m.settings };
	delete s._orig;
	out.settings = { changed: same(s, m.settings._orig) ? 0 : 1 };
	out.dmmPrefs = { changed: dmmPrefsChanged(m) ? 1 : 0 };
	return out;
}
