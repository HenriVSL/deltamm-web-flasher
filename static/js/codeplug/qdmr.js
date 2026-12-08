// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// QDMR's YAML codeplug format for the parts this editor covers: radio IDs,
// contacts, receive group lists, channels, zones, scan lists, roaming
// channels and zones, and a few settings. Export writes what QDMR reads;
// import replaces those parts of a model decoded from a base image (a read of
// the radio), numbering entries in file order as QDMR does.

import * as L from "./layout.js";
import { addEntry, maxOf, toneConflict } from "./model.js";
import { formatFrequency, frequencyError, parseFrequency, parseTone, MAX_DMR_ID } from "./fields.js";
import { parse, stringify, Tag, flow } from "./yaml.js";

export class QdmrError extends Error {}

export const QDMR_VERSION = "0.15.1";

const POWER_OUT = ["Low", "Mid", "High", "Max"]; // AnyTone low, mid, high, turbo
const POWER_IN = { Min: 0, Low: 0, Mid: 1, High: 2, Max: 3 };
const CALL_OUT = ["PrivateCall", "GroupCall", "AllCall"];
const CALL_IN = { PrivateCall: 0, GroupCall: 1, AllCall: 2 };

const isTag = (v, tag) => v instanceof Tag && v.tag === tag;
const untag = (v) => (v instanceof Tag ? v.value : v);
const freqText = (hz) => `${formatFrequency(hz)} MHz`;

function toneOut(t) {
	if (!t) return undefined;
	if (t.ctcss != null) return { ctcss: `${(t.ctcss / 10).toFixed(1)} Hz` };
	return { dcs: `${t.inverted ? "i" : "n"}${t.dcs.toString(8).padStart(3, "0")}` };
}

function toneIn(v, where) {
	v = untag(v);
	if (v == null || v === "") return null;
	if (typeof v !== "object") throw new QdmrError(`${where}: a tone is {ctcss: ...} or {dcs: ...}`);
	const text = v.ctcss != null ? String(untag(v.ctcss)).replace(/\s*Hz$/i, "") : v.dcs != null ? String(untag(v.dcs)) : "";
	if (!text) return null;
	try {
		const t = parseTone(v.ctcss != null ? text : /^[nNiI-]/.test(text) ? text : `n${text}`);
		if (v.ctcss != null && t?.ctcss == null) throw new Error("not a CTCSS tone");
		return t;
	} catch (e) {
		throw new QdmrError(`${where}: ${e.message}`);
	}
}

// --- Export ---

/// QDMR YAML text for model @p m.
export function exportQdmr(m) {
	const ids = {};
	const named = (kind, prefix, list) => {
		ids[kind] = new Map(list.map((e, i) => [kind === "zones" ? e.id : e.slot, `${prefix}${i + 1}`]));
	};
	named("radioIds", "id", m.radioIds);
	named("contacts", "cont", m.contacts);
	named("groupLists", "grp", m.groupLists);
	named("channels", "ch", m.channels);
	named("zones", "zone", m.zones);
	named("scanLists", "scan", m.scanLists);
	named("roamingChannels", "rch", m.roamingChannels);
	named("roamingZones", "roam", m.roamingZones);
	const ref = (kind, key) => ids[kind].get(key);
	const refs = (kind, keys) => flow(keys.map((k) => ref(kind, k)).filter(Boolean));

	const s = m.settings;
	const primary = m.radioIds.find((r) => r.number === s.primaryNumber) ?? m.radioIds[0];
	const doc = { version: QDMR_VERSION, settings: {} };
	if (primary) doc.settings.defaultID = ref("radioIds", primary.slot);
	doc.settings.boot = { message1: s.intro1, message2: s.intro2 };
	const anytone = {};
	if (ref("zones", s.zoneA)) anytone.zoneA = ref("zones", s.zoneA);
	if (ref("zones", s.zoneB)) anytone.zoneB = ref("zones", s.zoneB);
	anytone.roamingSettings = { autoRoam: s.autoRoam };
	if (s.roamingZone != null && ref("roamingZones", s.roamingZone)) anytone.roamingSettings.defaultZone = ref("roamingZones", s.roamingZone);
	doc.settings.anytone = anytone;

	doc.radioIDs = m.radioIds.map((r) => ({ dmr: flow({ id: ref("radioIds", r.slot), name: r.name, number: r.number }) }));
	doc.contacts = m.contacts.map((c) => ({
		dmr: flow({ id: ref("contacts", c.slot), name: c.name, ring: false, type: CALL_OUT[c.type] ?? "GroupCall", number: c.number }),
	}));
	doc.groupLists = m.groupLists.map((g) => flow({ id: ref("groupLists", g.slot), name: g.name, contacts: refs("contacts", g.members) }));
	doc.channels = m.channels.map((c) => {
		const ch = {
			id: ref("channels", c.slot),
			name: c.name,
			rxFrequency: freqText(c.rxHz),
			txFrequency: freqText(c.txHz),
			rxOnly: c.rxOnly,
			power: POWER_OUT[c.power],
		};
		if (c.scanList != null && ref("scanLists", c.scanList)) ch.scanList = ref("scanLists", c.scanList);
		if (c.mode === 0 || c.mode === 2) {
			// FM, and A+D (FM transmit): QDMR has no mixed channels
			ch.bandwidth = c.wide ? "Wide" : "Narrow";
			if (c.rxTone) ch.rxTone = flow(toneOut(c.rxTone));
			if (c.txTone) ch.txTone = flow(toneOut(c.txTone));
			return { fm: ch };
		}
		ch.colorCode = c.colorCode;
		ch.timeSlot = c.timeSlot === 2 ? "TS2" : "TS1";
		ch.radioId = ref("radioIds", c.radioId) ?? new Tag("!default", "");
		if (c.groupList != null && ref("groupLists", c.groupList)) ch.groupList = ref("groupLists", c.groupList);
		if (ref("contacts", c.contact)) ch.contact = ref("contacts", c.contact);
		if (c.roaming) ch.roaming = new Tag("!default", "");
		return { dmr: ch };
	});
	doc.zones = m.zones.map((z) => ({ id: ref("zones", z.id), name: z.name, A: refs("channels", z.members), B: flow([]), anytone: { hidden: z.hidden } }));
	doc.scanLists = m.scanLists.map((l) => {
		const out = { id: ref("scanLists", l.slot), name: l.name };
		for (const k of ["primary", "secondary"]) {
			if (l[k] === "selected") out[k] = new Tag("!selected", "");
			else if (l[k] != null && ref("channels", l[k])) out[k] = ref("channels", l[k]);
		}
		out.channels = refs("channels", l.members);
		return out;
	});
	doc.roamingChannels = m.roamingChannels.map((r) => {
		const out = { id: ref("roamingChannels", r.slot), name: r.name, rxFrequency: freqText(r.rxHz), txFrequency: freqText(r.txHz) };
		if (r.colorCode != null) out.colorCode = r.colorCode;
		out.timeSlot = r.timeSlot === 2 ? "TS2" : "TS1";
		return out;
	});
	doc.roamingZones = m.roamingZones.map((z) => ({ id: ref("roamingZones", z.slot), name: z.name, channels: refs("roamingChannels", z.members) }));
	for (const k of ["radioIDs", "contacts", "groupLists", "channels", "zones", "scanLists", "roamingChannels", "roamingZones"]) {
		if (!doc[k].length) delete doc[k];
	}
	return "---\n" + stringify(doc) + "...\n";
}

// --- Import ---

// The entry of a YAML list item: {dmr: {...}} -> ["dmr", {...}], a plain map -> [null, map]
function element(x) {
	x = untag(x);
	if (x && typeof x === "object" && !Array.isArray(x)) {
		const keys = Object.keys(x);
		if (keys.length === 1 && x[keys[0]] && typeof untag(x[keys[0]]) === "object" && !Array.isArray(untag(x[keys[0]]))) {
			return [keys[0], untag(x[keys[0]])];
		}
		return [null, x];
	}
	return [null, null];
}

const asList = (v) => (Array.isArray(untag(v)) ? untag(v) : []);

/// Replaces the covered parts of @p model (decoded from the base image) with
/// the codeplug in QDMR YAML @p text. Returns the warnings; throws QdmrError.
export function importQdmr(model, text) {
	let doc;
	try {
		doc = parse(text);
	} catch (e) {
		throw new QdmrError(`not a readable YAML file: ${e.message}`);
	}
	if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new QdmrError("not a QDMR codeplug file");
	const warnings = [];
	const warn = (t) => warnings.length < 200 && warnings.push(t);
	const m = model;
	for (const k of ["radioIds", "contacts", "groupLists", "channels", "zones", "scanLists", "roamingChannels", "roamingZones"]) m[k] = [];
	m.contactOrder = null;
	const maps = {};
	const name = (v, where) => {
		let s = String(untag(v) ?? "");
		const clean = s.replace(/[^\x20-\x7e]/g, "?");
		if (clean !== s) warn(`${where}: characters outside ASCII replaced by ?`);
		if (clean.length > 16) warn(`${where}: name cut to 16 characters`);
		return clean.slice(0, 16);
	};
	const limit = (kind, list, what) => {
		if (list.length > maxOf(kind)) {
			warn(`${list.length} ${what} in the file; the radio holds ${maxOf(kind)}, the rest are left out`);
			return list.slice(0, maxOf(kind));
		}
		return list;
	};
	const freq = (v, where) => {
		const hz = parseFrequency(untag(v));
		const err = frequencyError(hz);
		if (err) throw new QdmrError(`${where}: ${err}`);
		return hz;
	};
	const look = (kind, id, where) => {
		if (id == null || id instanceof Tag) return undefined;
		const v = maps[kind]?.get(String(id));
		if (v === undefined) warn(`${where}: unknown reference ${id}`);
		return v;
	};

	maps.radioIds = new Map();
	limit("radioIds", asList(doc.radioIDs), "radio IDs").forEach((x, i) => {
		const [, r] = element(x);
		if (!r) return;
		const number = Number(untag(r.number));
		if (!Number.isInteger(number) || number < 1 || number > MAX_DMR_ID) {
			warn(`radio ID ${r.id ?? i + 1}: number ${r.number} left out`);
			return;
		}
		const e = addEntry(m, "radioIds", { slot: m.radioIds.length, name: name(r.name, `radio ID ${r.id}`), number });
		maps.radioIds.set(String(r.id), e.slot);
	});

	maps.contacts = new Map();
	limit("contacts", asList(doc.contacts), "contacts").forEach((x) => {
		const [kind, c] = element(x);
		if (!c || (kind && kind !== "dmr" && kind !== "digital")) return; // DTMF and M17 contacts have no place here
		const type = CALL_IN[untag(c.type)] ?? 1;
		const number = type === 2 && c.number == null ? MAX_DMR_ID : Number(untag(c.number));
		if (!Number.isInteger(number) || number < 1 || number > MAX_DMR_ID) {
			warn(`contact ${c.name}: number ${c.number} left out`);
			return;
		}
		const e = addEntry(m, "contacts", { slot: m.contacts.length, name: name(c.name, `contact ${c.id}`), type, number });
		maps.contacts.set(String(c.id), e.slot);
	});

	maps.groupLists = new Map();
	const groupDefs = limit("groupLists", asList(doc.groupLists), "group lists");
	groupDefs.forEach((x) => {
		const [, g] = element(x);
		if (!g) return;
		const e = addEntry(m, "groupLists", { slot: m.groupLists.length, name: name(g.name, `group list ${g.id}`), members: [] });
		e._yaml = g;
		maps.groupLists.set(String(g.id), e.slot);
	});
	for (const e of m.groupLists) {
		const members = asList(e._yaml.contacts).map((id) => look("contacts", id, `group list ${e.name}`)).filter((v) => v != null);
		if (members.length > L.MAX_GROUP_MEMBERS) warn(`group list ${e.name}: only the first ${L.MAX_GROUP_MEMBERS} contacts fit`);
		e.members = members.slice(0, L.MAX_GROUP_MEMBERS);
		delete e._yaml;
	}

	// Scan lists and roaming zones are numbered before channels refer to them.
	maps.scanLists = new Map();
	const scanDefs = limit("scanLists", asList(doc.scanLists ?? doc.scanlists), "scan lists");
	scanDefs.forEach((x) => {
		const [, l] = element(x);
		if (!l) return;
		const e = addEntry(m, "scanLists", { slot: m.scanLists.length, name: name(l.name, `scan list ${l.id}`) });
		e._yaml = l;
		maps.scanLists.set(String(l.id), e.slot);
	});
	maps.roamingChannels = new Map();
	limit("roamingChannels", asList(doc.roamingChannels), "roaming channels").forEach((x) => {
		const [, r] = element(x);
		if (!r) return;
		const where = `roaming channel ${r.name ?? r.id}`;
		const cc = r.colorCode == null ? null : Number(untag(r.colorCode));
		if (cc != null && !(Number.isInteger(cc) && cc >= 0 && cc <= 15)) throw new QdmrError(`${where}: colour code ${r.colorCode}`);
		const e = addEntry(m, "roamingChannels", {
			slot: m.roamingChannels.length,
			name: name(r.name, where),
			rxHz: freq(r.rxFrequency, where),
			txHz: freq(r.txFrequency, where),
			colorCode: cc,
			timeSlot: untag(r.timeSlot) === "TS2" ? 2 : 1,
		});
		maps.roamingChannels.set(String(r.id), e.slot);
	});
	maps.roamingZones = new Map();
	limit("roamingZones", asList(doc.roamingZones), "roaming zones").forEach((x) => {
		const [, z] = element(x);
		if (!z) return;
		const members = asList(z.channels).map((id) => look("roamingChannels", id, `roaming zone ${z.name}`)).filter((v) => v != null);
		if (members.length > L.MAX_ROAMING_MEMBERS) warn(`roaming zone ${z.name}: only the first ${L.MAX_ROAMING_MEMBERS} channels fit`);
		const e = addEntry(m, "roamingZones", { slot: m.roamingZones.length, name: name(z.name, `roaming zone ${z.id}`), members: members.slice(0, L.MAX_ROAMING_MEMBERS) });
		maps.roamingZones.set(String(z.id), e.slot);
	});

	const settings = untag(doc.settings) ?? {};
	const defaultId = look("radioIds", untag(settings.defaultID), "settings") ?? 0;
	const defaultPower = POWER_IN[untag(settings.power)] ?? 2;
	maps.channels = new Map();
	limit("channels", asList(doc.channels), "channels").forEach((x) => {
		const [kind, c] = element(x);
		if (!c) return;
		const where = `channel ${c.name ?? c.id}`;
		const digital = kind === "dmr" || kind === "digital";
		if (!digital && kind !== "fm" && kind !== "analog") {
			warn(`${where}: ${kind} channels have no place on this radio, left out`);
			return;
		}
		const v = {
			slot: m.channels.length,
			name: name(c.name, where),
			rxHz: freq(c.rxFrequency, where),
			txHz: c.txFrequency == null ? null : freq(c.txFrequency, where),
			mode: digital ? 1 : 0,
			power: isTag(c.power, "!default") || c.power == null ? defaultPower : (POWER_IN[untag(c.power)] ?? defaultPower),
			rxOnly: untag(c.rxOnly) === true,
			scanList: look("scanLists", untag(c.scanList), where) ?? null,
		};
		v.txHz ??= v.rxHz;
		if (digital) {
			const cc = Number(untag(c.colorCode) ?? 1);
			if (!(Number.isInteger(cc) && cc >= 0 && cc <= 15)) throw new QdmrError(`${where}: colour code ${c.colorCode}`);
			Object.assign(v, {
				wide: false,
				colorCode: cc,
				timeSlot: untag(c.timeSlot) === "TS2" ? 2 : 1,
				radioId: isTag(c.radioId, "!default") || c.radioId == null ? defaultId : (look("radioIds", untag(c.radioId), where) ?? defaultId),
				groupList: look("groupLists", untag(c.groupList), where) ?? null,
				contact: look("contacts", untag(c.contact), where) ?? 0,
				roaming: c.roaming != null,
			});
		} else {
			Object.assign(v, {
				wide: untag(c.bandwidth) !== "Narrow",
				rxTone: toneIn(c.rxTone, where),
				txTone: toneIn(c.txTone, where),
				radioId: defaultId,
				roaming: true, // the exclusion bit stays clear, as QDMR leaves it; FM channels never roam
			});
			const conflict = toneConflict(v.rxTone, v.txTone);
			if (conflict) throw new QdmrError(`${where}: ${conflict}`);
		}
		const e = addEntry(m, "channels", v);
		maps.channels.set(String(c.id), e.slot);
	});
	for (const e of m.scanLists) {
		const l = e._yaml;
		const members = asList(l.channels).map((id) => look("channels", id, `scan list ${e.name}`)).filter((v) => v != null);
		if (members.length > L.MAX_SCAN_MEMBERS) warn(`scan list ${e.name}: only the first ${L.MAX_SCAN_MEMBERS} channels fit`);
		e.members = members.slice(0, L.MAX_SCAN_MEMBERS);
		for (const k of ["primary", "secondary"]) {
			if (isTag(l[k], "!selected")) e[k] = "selected";
			else e[k] = look("channels", untag(l[k]), `scan list ${e.name}`) ?? null;
		}
		delete e._yaml;
	}

	maps.zones = new Map();
	limit("zones", asList(doc.zones), "zones").forEach((x) => {
		const [, z] = element(x);
		if (!z) return;
		const where = `zone ${z.name ?? z.id}`;
		const members = asList(z.A).map((id) => look("channels", id, where)).filter((v) => v != null);
		if (asList(z.B).length) warn(`${where}: the radio has one channel list per zone; list B left out`);
		if (members.length > L.MAX_ZONE_MEMBERS) warn(`${where}: only the first ${L.MAX_ZONE_MEMBERS} channels fit`);
		const e = addEntry(m, "zones", { name: name(z.name, where), members: members.slice(0, L.MAX_ZONE_MEMBERS), hidden: untag(untag(z.anytone)?.hidden) === true });
		maps.zones.set(String(z.id), e.id);
	});

	// Settings this editor covers.
	const s = m.settings;
	const anytone = untag(settings.anytone) ?? {};
	s.zoneA = look("zones", untag(anytone.zoneA), "settings") ?? m.zones[0]?.id ?? null;
	s.zoneB = look("zones", untag(anytone.zoneB), "settings") ?? m.zones[0]?.id ?? null;
	const roaming = untag(anytone.roamingSettings) ?? {};
	if (roaming.autoRoam != null) s.autoRoam = untag(roaming.autoRoam) === true;
	s.roamingZone = look("roamingZones", untag(roaming.defaultZone), "settings") ?? (m.roamingZones.length ? 0 : s.roamingZone);
	const boot = untag(settings.boot) ?? {};
	const line1 = boot.message1 ?? settings.introLine1, line2 = boot.message2 ?? settings.introLine2;
	if (line1 != null) s.intro1 = name(line1, "startup text");
	if (line2 != null) s.intro2 = name(line2, "startup text");
	const primary = m.radioIds.find((r) => r.slot === defaultId);
	if (primary) {
		s.primaryNumber = primary.number;
		s.primaryName = primary.name;
	}
	// The channel numbers changed: APRS goes out on the current channel.
	s.aprsChannels = s.aprsChannels.map(() => L.APRS_CURRENT_CHANNEL);
	return warnings;
}
