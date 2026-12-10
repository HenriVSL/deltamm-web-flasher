// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// The codeplug editor page: reading and writing the radio, image and QDMR
// files, the tables and undo. codeplug/#sim swaps the serial port for a
// practice radio in the page (fakeradio.js); codeplug/#sim-factory makes it
// rewrite whole flash blocks on a write, as the factory firmware does;
// codeplug/#sim-prefs gives it a DeltaMM settings record.

import { download } from "../bytes.js";
import { knownPorts, requestPort, SerialLink, serialSupported } from "../serial.js";
import { h, $ } from "./dom.js";
import { FakeRadio } from "./fakeradio.js";
import {
	dmrIdError, formatFrequency, frequencyError, nameError, parseFrequency, parseInteger, parseTone, toneText,
} from "./fields.js";
import { Grid } from "./grid.js";
import { CodeplugImage } from "./image.js";
import * as L from "./layout.js";
import {
	addEntry, carryDmmPrefs, changes, CONTACT_TYPES, decode, deleteEntry, encode, maxOf, MODES, POWERS, toneConflict,
} from "./model.js";
import { FIELDS as DMM_FIELDS, OFFSET_MAX_HZ, OFFSET_STEP_MILLI_HZ, offsetText, roundOffset, valueText } from "./dmm_prefs.js";
import { describeRows, overlay, readCodeplug, writeCodeplug, writePlan, writeSummary } from "./plan.js";
import { AbortedError, ProgrammingSession } from "./protocol.js";
import { exportQdmr, importQdmr } from "./qdmr.js";

const SIM = ["#sim", "#sim-factory", "#sim-prefs"].includes(location.hash);
const state = {
	base: null, // CodeplugImage the model was decoded from
	origin: null, // "radio": base is what this radio holds; "file": an image file
	model: null,
	past: [],
	future: [],
	tab: "channels",
	busy: false,
	abort: null,
	port: null,
	fake: SIM
		? new FakeRadio({
			delayMs: 0,
			blockRewrite: location.hash === "#sim-factory" ? "factory" : "deltamm",
			dmmPrefs: location.hash === "#sim-prefs" ? { frequencyOffset: 1938, menuHelp: 0, dmrMicGain: 18, clockUtc: 1 } : undefined,
		})
		: null,
	selected: {}, // tab part -> selected entry (for member editors)
};

// --- Status, progress, log ---

function status(text, kind = "info") {
	const el = $("#status");
	el.className = `note ${kind}`;
	el.textContent = text;
	el.hidden = !text;
}

function log(text) {
	const el = $("#log");
	el.textContent += `${new Date().toLocaleTimeString()}  ${text}\n`;
	el.scrollTop = el.scrollHeight;
}

function progress(done, total, phase) {
	const p = $("#progress");
	p.hidden = false;
	p.max = total || 1;
	p.value = done;
	const what = { tables: "Reading tables", entries: "Reading entries", blocks: "Reading the blocks to rewrite", write: "Writing" }[phase] ?? phase;
	// Stopping between rows would leave related tables out of step.
	$("#stop").hidden = !state.busy || phase === "write";
	$("#progress-text").textContent = `${what}: ${done} / ${total} rows`;
}

function setBusy(busy) {
	state.busy = busy;
	$("#stop").hidden = !busy;
	if (!busy) {
		$("#progress").hidden = true;
		$("#progress-text").textContent = "";
	}
	updateButtons();
}

function updateButtons() {
	const has = !!state.model;
	const b = state.busy;
	$("#read").disabled = b || (!SIM && !serialSupported());
	$("#write").disabled = b || !has || (!SIM && !serialSupported());
	$("#open").disabled = b;
	$("#save").disabled = b || !has;
	$("#import").disabled = b || !has;
	$("#export").disabled = b || !has;
	$("#undo").disabled = b || !state.past.length;
	$("#redo").disabled = b || !state.future.length;
	$("#editor").hidden = !has;
	$("#start").hidden = has;
	const summary = has ? changeText(changes(state.model)) : "";
	$("#changes").textContent = summary ? `Not yet written: ${summary}` : has ? "No changes since the codeplug was read." : "";
}

const KIND_NAMES = {
	channels: "channels", zones: "zones", contacts: "contacts", groupLists: "RX group lists", scanLists: "scan lists",
	roamingChannels: "roaming channels", roamingZones: "roaming zones", radioIds: "radio IDs",
};

function changeText(c) {
	const parts = [];
	for (const [kind, name] of Object.entries(KIND_NAMES)) {
		const { added, changed, removed } = c[kind];
		const bits = [added && `${added} added`, changed && `${changed} changed`, removed && `${removed} removed`].filter(Boolean);
		if (bits.length) parts.push(`${name} ${bits.join(", ")}`);
	}
	if (c.settings.changed) parts.push("radio settings changed");
	if (c.dmmPrefs?.changed) parts.push("DeltaMM settings changed");
	return parts.join("; ");
}

// --- Undo ---

function undo() {
	if (!state.past.length) return;
	state.future.push(structuredClone(state.model));
	state.model = state.past.pop();
	render();
}

function redo() {
	if (!state.future.length) return;
	state.past.push(structuredClone(state.model));
	state.model = state.future.pop();
	render();
}

/// Runs @p fn as one undoable change; an error text from it (or a throw)
/// cancels the change. @p redraw: false for a cell edit, whose grid shows
/// the new value itself and keeps the keyboard focus.
function change(fn, { redraw = true } = {}) {
	const before = structuredClone(state.model);
	let err;
	try {
		err = fn();
	} catch (e) {
		err = e.message;
	}
	if (err) {
		// set() checks before it changes anything; a half-done change is undone
		if (JSON.stringify(before) !== JSON.stringify(state.model)) {
			state.model = before;
			render();
		}
		return err;
	}
	state.past.push(before);
	if (state.past.length > 100) state.past.shift();
	state.future = [];
	if (redraw) render();
	else {
		updateButtons();
		refreshCounts();
		renderMembers();
	}
	return null;
}

function refreshCounts() {
	for (const b of document.querySelectorAll("#tabs .tab")) {
		const id = b.dataset.tab;
		b.querySelector(".count").textContent = tabCount(id);
	}
}

// --- Loading a codeplug ---

function load(image, origin) {
	const model = decode(image);
	state.base = image;
	state.origin = origin;
	state.model = model;
	state.past = [];
	state.future = [];
	state.selected = {};
	render();
}

// --- The radio ---

async function openLink() {
	if (SIM) return { link: state.fake.link, close: async () => {} };
	if (!state.port) {
		const known = await knownPorts();
		state.port = known.length === 1 ? known[0] : await requestPort();
	}
	let link;
	try {
		link = await SerialLink.open(state.port);
	} catch (e) {
		state.port = null;
		throw new Error(`cannot open the serial port (${e.message}); close other programs using it and try again`);
	}
	return { link, close: () => link.close() };
}

/// Opens the port, enters program mode, checks the radio, runs @p fn(session).
async function withRadio(fn) {
	const controller = new AbortController();
	state.abort = controller;
	setBusy(true);
	let opened;
	try {
		opened = await openLink();
	} catch (e) {
		state.abort = null;
		setBusy(false);
		throw e.name === "NotFoundError" ? new Error("no serial port was chosen") : e;
	}
	const { link, close } = opened;
	const session = new ProgrammingSession(link, { signal: controller.signal, log });
	try {
		log("Entering programming mode…");
		try {
			await session.enter();
		} catch (e) {
			// perhaps the wrong port (DeltaMM's log port): ask again next time
			if (!SIM) state.port = null;
			throw e;
		}
		const id = await session.identify();
		log(`Radio: ${id.model}, version ${id.version}`);
		if (id.model !== L.MODEL) throw new Error(`this editor is for the AT-D878UVII (${L.MODEL}); the radio says it is ${id.model}`);
		return await fn(session, id);
	} finally {
		try {
			await session.end();
		} catch {
			// the radio may be gone or restarting
		}
		await close();
		state.abort = null;
		setBusy(false);
	}
}

async function readRadio() {
	if (state.model && changeText(changes(state.model)) && !confirm("Reading replaces your changes that are not yet written. Read anyway?")) return;
	status("Reading the radio…");
	try {
		const t0 = Date.now();
		const image = await withRadio(async (session, id) => {
			const img = await readCodeplug(session, { onProgress: progress });
			img.meta = { model: id.model, version: id.version, band: id.band, source: SIM ? "practice radio" : "radio" };
			log(`Read ${img.rows.size} rows in ${((Date.now() - t0) / 1000).toFixed(1)} s (${session.retries} retries).`);
			return img;
		});
		load(image, "radio");
		status(`Read the codeplug: ${state.model.channels.length} channels, ${state.model.zones.length} zones, ${state.model.contacts.length} contacts.`, "ok");
	} catch (e) {
		failed(e, "Reading failed");
	}
}

function failed(e, what) {
	if (e instanceof AbortedError) status(`${what}: stopped.`, "warn");
	else status(`${what}: ${e.message}`, "bad");
	log(`${what}: ${e.message}`);
	if (!(e instanceof AbortedError)) console.error(e);
}

async function writeRadio() {
	let image, base, rows;
	try {
		if (state.origin === "radio") {
			base = state.base;
			image = encode(state.model, base.clone());
			rows = writePlan(image, base);
		} else {
			// An image file: what the radio holds now comes first, the file's rows go over it.
			if (!confirm("This codeplug came from a file. The radio is read first, then the file is written over what it holds. Continue?")) return;
			status("Reading the radio before writing the file…");
			base = await withRadio((session, id) =>
				readCodeplug(session, { onProgress: progress }).then((img) => {
					img.meta = { model: id.model, version: id.version, band: id.band, source: "radio" };
					return img;
				}),
			);
			const merged = overlay(base, encode(state.model, state.base.clone()));
			const onRadio = decode(merged);
			carryDmmPrefs(state.model, onRadio); // the radio keeps its own DeltaMM record; edits go on top
			image = encode(onRadio, merged, { force: true });
			rows = writePlan(image, base);
		}
	} catch (e) {
		failed(e, "Cannot write");
		return;
	}
	if (!rows.length) {
		status("Nothing to write: the radio already holds this codeplug.", "ok");
		return;
	}
	if (!(await confirmWrite(rows, writeSummary(image, base, rows)))) return;
	status("Writing the radio…");
	try {
		const t0 = Date.now();
		const done = await withRadio((session) => writeCodeplug(session, image, base, rows, { onProgress: progress }));
		log(
			`Wrote ${done.written.length} rows (${rows.length} changed) in ${done.blocks.length} block${done.blocks.length === 1 ? "" : "s"} ` +
				`of 128 KB in ${((Date.now() - t0) / 1000).toFixed(1)} s.`,
		);
		image.meta = { ...base.meta };
		load(image, "radio");
		status("Written. The radio restarts to use the new codeplug; give it a few seconds.", "ok");
	} catch (e) {
		failed(e, "Writing failed");
		log(
			"The write did not complete. Leave the radio on for 15 s: it then drops the flash block it was writing and keeps that block's previous contents. " +
				"Blocks completed before the stop are kept, so the codeplug may be partly written: read the radio again, check it, and write again.",
		);
	}
}

function confirmWrite(rows, plan) {
	const d = $("#confirm");
	const summary = changeText(changes(state.model)) || "the codeplug from the file";
	const n = plan.blocks.length;
	const blocks = n === 1 ? "the 128 KB flash block they are in" : `the ${n} flash blocks of 128 KB they are in`;
	$("#confirm-body").replaceChildren(
		h("p", {}, `Write to the radio: ${summary}.`),
		h("p", {}, `${rows.length} rows of 16 bytes change (${describeRows(rows)}).`),
		h(
			"p",
			{},
			`Every row that holds data in ${blocks} is sent again with them: ${plan.known} rows the editor holds, ` +
				"plus any other rows the radio holds there. The factory firmware rewrites a whole 128 KB block when it is written to " +
				"and keeps only the rows sent in that session, so the rest of the block would otherwise be erased; " +
				"DeltaMM does not need this but accepts it.",
		),
		h(
			"p",
			{ class: "muted" },
			`First ${plan.blockReads} rows are read (the whole block${n === 1 ? "" : "s"}, about ${Math.ceil(plan.blockReads / 1000)} s) ` +
				"and checked to still hold what was read before; nothing is written if they do not. " +
				"Keep the radio on and the cable in until it is done.",
		),
	);
	d.showModal();
	return new Promise((resolve) => {
		d.addEventListener("close", () => resolve(d.returnValue === "write"), { once: true });
	});
}

// --- Files ---

function stamp() {
	const d = new Date();
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function saveImage() {
	const img = encode(state.model, state.base.clone());
	img.meta = { ...state.base.meta, savedAt: new Date().toISOString() };
	download(`d878uv2-codeplug-${stamp()}.d878img`, img.serialize());
	log(`Saved an image of ${img.rows.size} rows.`);
}

async function openImage(file) {
	try {
		const img = CodeplugImage.parse(new Uint8Array(await file.arrayBuffer()));
		if (img.meta.model && img.meta.model !== L.MODEL) throw new Error(`the image is of a ${img.meta.model}, not an AT-D878UVII`);
		load(img, "file");
		status(`Opened ${file.name}. Writing it reads the radio first and writes what differs, with the rest of each flash block it falls in.`, "ok");
	} catch (e) {
		failed(e, `Cannot open ${file.name}`);
	}
}

async function importYaml(file) {
	const text = await file.text();
	if (changeText(changes(state.model)) && !confirm("Importing replaces the channels, zones, contacts and lists. Continue?")) return;
	const err = change(() => {
		const warnings = importQdmr(state.model, text);
		for (const w of warnings) log(`Import: ${w}`);
		status(`Imported ${file.name}: ${state.model.channels.length} channels, ${state.model.zones.length} zones, ${state.model.contacts.length} contacts${warnings.length ? `; ${warnings.length} notes in the log` : ""}. Per-channel settings this editor does not show get their defaults, as when QDMR writes.`, warnings.length ? "warn" : "ok");
	});
	if (err) failed(new Error(err), `Cannot import ${file.name}`);
}

function exportYaml() {
	download(`d878uv2-codeplug-${stamp()}.yaml`, new TextEncoder().encode(exportQdmr(state.model)), "application/yaml");
}

// --- Tables ---

const m = () => state.model;
const nameOf = (list, slot, none = "—") => {
	if (slot == null) return none;
	const e = list.find((x) => x.slot === slot);
	return e ? e.name || `#${slot + 1}` : `(unused #${slot + 1})`;
};

function textColumn(key, label, { width = "10rem", check = nameError } = {}) {
	return { key, label, width, get: (r) => r[key], set: (r, v) => check(v) ?? void (r[key] = v) };
}

function freqColumn(key, label, { readOnly } = {}) {
	return {
		key, label, width: "7rem", numeric: true, readOnly,
		get: (r) => r[key],
		format: (v) => formatFrequency(v),
		set(r, v) {
			const hz = parseFrequency(v);
			const err = frequencyError(hz);
			if (err) return err;
			r[key] = hz;
		},
	};
}

function refColumn(key, label, kind, { none = true, readOnly, filter = () => true } = {}) {
	return {
		key, label, type: "select", width: "9rem", readOnly,
		get: (r) => r[key],
		options: () => [...(none ? [[null, "—"]] : []), ...m()[kind].filter(filter).map((e) => [e.slot, e.name || `#${e.slot + 1}`])],
		format: (v) => nameOf(m()[kind], v, none ? "—" : "?"),
		set: (r, v) => void (r[key] = v),
	};
}

const isFm = (c) => c.mode === 0;
const isDmr = (c) => c.mode === 1;

function toneColumn(key, label) {
	return {
		key, label, width: "6rem", readOnly: isDmr,
		get: (r) => r[key],
		format: (v) => toneText(v),
		editValue: (v) => toneText(v),
		set(r, v) {
			const t = parseTone(v);
			const other = key === "rxTone" ? r.txTone : r.rxTone;
			const err = toneConflict(key === "rxTone" ? t : other, key === "rxTone" ? other : t);
			if (err) return err;
			r[key] = t;
		},
	};
}

function numberColumn(key, label, lo, hi, { readOnly } = {}) {
	return {
		key, label, width: "4rem", numeric: true, readOnly,
		get: (r) => r[key],
		set(r, v) {
			const n = parseInteger(v);
			if (n == null || n < lo || n > hi) return `${lo}-${hi}`;
			r[key] = n;
		},
	};
}

const slotColumn = { key: "slot", label: "#", width: "3.5rem", numeric: true, readOnly: true, get: (r) => r.slot + 1 };

const PARTS = {
	channels: {
		kind: "channels",
		title: "Channels",
		help: "Channel numbers stay as they are on the radio; arrange the order in zones. Double-click or type in a cell to edit.",
		columns: () => [
			slotColumn,
			textColumn("name", "Name"),
			{ key: "mode", label: "Mode", type: "select", width: "5rem", get: (r) => r.mode, options: () => MODES.map((t, i) => [i, t]), set: (r, v) => void (r.mode = v) },
			freqColumn("rxHz", "RX MHz"),
			freqColumn("txHz", "TX MHz"),
			{ key: "power", label: "Power", type: "select", width: "5rem", get: (r) => r.power, options: () => POWERS.map((t, i) => [i, t]), set: (r, v) => void (r.power = v) },
			{ key: "wide", label: "Bandwidth", type: "select", width: "6rem", readOnly: isDmr, get: (r) => r.wide, options: () => [[false, "12.5 kHz"], [true, "25 kHz"]], set: (r, v) => void (r.wide = v) },
			toneColumn("rxTone", "RX tone"),
			toneColumn("txTone", "TX tone"),
			numberColumn("colorCode", "CC", 0, 15, { readOnly: isFm }),
			{ key: "timeSlot", label: "Slot", type: "select", width: "4rem", readOnly: isFm, get: (r) => r.timeSlot, options: () => [[1, "TS1"], [2, "TS2"]], set: (r, v) => void (r.timeSlot = v) },
			refColumn("contact", "TX contact", "contacts", { none: false, readOnly: isFm }),
			refColumn("groupList", "RX group list", "groupLists", { readOnly: isFm }),
			refColumn("scanList", "Scan list", "scanLists"),
			refColumn("radioId", "Radio ID", "radioIds", { none: false, readOnly: isFm }),
			{ key: "rxOnly", label: "RX only", type: "bool", width: "4rem", get: (r) => r.rxOnly, set: (r, v) => void (r.rxOnly = !!v) },
			{ key: "roaming", label: "Roaming", type: "bool", width: "4.5rem", readOnly: isFm, get: (r) => r.roaming, set: (r, v) => void (r.roaming = !!v) },
		],
		duplicate: true,
	},
	zones: {
		kind: "zones",
		title: "Zones",
		help: "The zone order here is the radio's zone order. Select a zone to edit its channels below.",
		columns: () => [
			{ key: "pos", label: "#", width: "3.5rem", numeric: true, readOnly: true, get: (r) => m().zones.indexOf(r) + 1 },
			textColumn("name", "Name"),
			{ key: "count", label: "Channels", width: "6rem", numeric: true, readOnly: true, get: (r) => r.members.length },
			{ key: "hidden", label: "Hidden", type: "bool", width: "5rem", get: (r) => r.hidden, set: (r, v) => void (r.hidden = !!v) },
		],
		reorder: true,
		members: { kind: "channels", max: L.MAX_ZONE_MEMBERS, label: "Channels in this zone" },
	},
	contacts: {
		kind: "contacts",
		title: "Contacts",
		help: "DMR contacts: talkgroups, private calls and all call.",
		columns: () => [
			slotColumn,
			textColumn("name", "Name"),
			{
				key: "number", label: "Number", width: "7rem", numeric: true, get: (r) => r.number,
				set(r, v) {
					const n = parseInteger(v);
					const err = dmrIdError(n);
					if (err) return err;
					r.number = n;
				},
			},
			{ key: "type", label: "Type", type: "select", width: "6rem", get: (r) => r.type, options: () => CONTACT_TYPES.map((t, i) => [i, t]), set: (r, v) => void (r.type = v) },
		],
	},
	groupLists: {
		kind: "groupLists",
		title: "RX group lists",
		help: "Talkgroups a DMR channel also listens to. Select a list to edit its talkgroups below.",
		columns: () => [
			slotColumn,
			textColumn("name", "Name"),
			{ key: "count", label: "Talkgroups", width: "6rem", numeric: true, readOnly: true, get: (r) => r.members.length },
		],
		members: { kind: "contacts", max: L.MAX_GROUP_MEMBERS, label: "Talkgroups in this list", filter: (c) => c.type === 1 },
	},
	scanLists: {
		kind: "scanLists",
		title: "Scan lists",
		help: "Select a scan list to edit its channels below. Priority channels are shown, not edited here.",
		columns: () => [
			slotColumn,
			textColumn("name", "Name"),
			{ key: "count", label: "Channels", width: "6rem", numeric: true, readOnly: true, get: (r) => r.members.length },
			{ key: "primary", label: "Priority 1", width: "8rem", readOnly: true, get: (r) => (r.primary === "selected" ? "Selected" : nameOf(m().channels, r.primary)) },
			{ key: "secondary", label: "Priority 2", width: "8rem", readOnly: true, get: (r) => (r.secondary === "selected" ? "Selected" : nameOf(m().channels, r.secondary)) },
		],
		members: { kind: "channels", max: L.MAX_SCAN_MEMBERS, label: "Channels in this scan list" },
	},
	roamingChannels: {
		kind: "roamingChannels",
		title: "Roaming channels",
		help: "One per repeater frequency pair. The colour code “channel's” uses the DMR channel's own.",
		columns: () => [
			slotColumn,
			textColumn("name", "Name"),
			freqColumn("rxHz", "RX MHz"),
			freqColumn("txHz", "TX MHz"),
			{
				key: "colorCode", label: "CC", width: "6rem", get: (r) => r.colorCode, format: (v) => (v == null ? "channel's" : String(v)),
				editValue: (v) => (v == null ? "" : String(v)),
				set(r, v) {
					if (String(v).trim() === "" || /^channel/i.test(String(v))) return void (r.colorCode = null);
					const n = parseInteger(v);
					if (n == null || n > 15) return "0-15, or empty for the channel's";
					r.colorCode = n;
				},
			},
			{ key: "timeSlot", label: "Slot", type: "select", width: "4rem", get: (r) => r.timeSlot, options: () => [[1, "TS1"], [2, "TS2"]], set: (r, v) => void (r.timeSlot = v) },
		],
	},
	roamingZones: {
		kind: "roamingZones",
		title: "Roaming zones",
		help: "The frequency pairs the radio may move between; the most used first. Select one to edit it below.",
		columns: () => [
			slotColumn,
			textColumn("name", "Name"),
			{ key: "count", label: "Channels", width: "6rem", numeric: true, readOnly: true, get: (r) => r.members.length },
		],
		members: { kind: "roamingChannels", max: L.MAX_ROAMING_MEMBERS, label: "Roaming channels in this zone" },
	},
	radioIds: {
		kind: "radioIds",
		title: "Radio IDs",
		help: "Your DMR IDs; each digital channel picks one.",
		columns: () => [
			slotColumn,
			textColumn("name", "Name"),
			{
				key: "number", label: "DMR ID", width: "7rem", numeric: true, get: (r) => r.number,
				set(r, v) {
					const n = parseInteger(v);
					const err = dmrIdError(n);
					if (err) return err;
					r.number = n;
				},
			},
		],
	},
};

const TABS = [
	["channels", "Channels", ["channels"]],
	["zones", "Zones", ["zones"]],
	["contacts", "Contacts", ["contacts"]],
	["groupLists", "RX groups", ["groupLists"]],
	["scanLists", "Scan lists", ["scanLists"]],
	["roaming", "Roaming", ["roamingChannels", "roamingZones"]],
	["radio", "Radio", ["radioIds"]],
];

function render() {
	updateButtons();
	if (!state.model) return;
	const tabs = $("#tabs");
	tabs.replaceChildren(
		...TABS.map(([id, label]) =>
			h("button", {
				type: "button", role: "tab", "aria-selected": String(state.tab === id), class: "tab", "data-tab": id,
				onclick: () => {
					state.tab = id;
					render();
				},
			}, label, h("span", { class: "count" }, tabCount(id))),
		),
	);
	const panel = $("#panel");
	const [, , parts] = TABS.find(([id]) => id === state.tab);
	panel.replaceChildren(
		...(state.tab === "radio" ? [radioForm(), dmmPrefsForm()] : []),
		...parts.map((p) => partView(p)),
	);
}

function tabCount(id) {
	const s = m();
	const n = { channels: s.channels, zones: s.zones, contacts: s.contacts, groupLists: s.groupLists, scanLists: s.scanLists, roaming: s.roamingZones, radio: s.radioIds }[id];
	return n ? String(n.length) : "";
}

function partView(id) {
	const part = PARTS[id];
	const kind = part.kind;
	const list = m()[kind];
	const filter = h("input", { type: "search", placeholder: "Filter", "aria-label": `Filter ${part.title}` });
	let grid;
	const commit = (row, col, value) => {
		if (!col.set) return "read only";
		// edit the row as it is now (an undo snapshot keeps the old one)
		return change(() => col.set(row, value), { redraw: false });
	};
	grid = new Grid({
		columns: part.columns(),
		rows: list,
		empty: `No ${part.title.toLowerCase()} yet.`,
		onChange: commit,
		onFocusRow: (row) => {
			if (part.members && row && state.selected[id] !== row) {
				state.selected[id] = row;
				renderMembers();
			}
		},
		onShortcut: (key) => {
			if (key === "z") undo();
			else if (key === "y") redo();
			else return false;
			return true;
		},
	});
	filter.addEventListener("input", () => grid.setFilter(filter.value));
	const targets = () => grid.targets();
	const actions = h("div", { class: "part-actions" },
		h("button", {
			type: "button", onclick: () => {
				const err = change(() => {
					const e = addEntry(m(), kind, { name: newName(part, list) });
					state.selected[id] = e;
				});
				if (err) status(err, "bad");
			},
		}, "Add"),
		part.duplicate ? h("button", {
			type: "button", onclick: () => {
				const rows = targets();
				if (!rows.length) return status("Select the channels to duplicate first.", "warn");
				const err = change(() => {
					for (const r of rows) {
						const { slot, _orig, _base, ...values } = r;
						addEntry(m(), kind, structuredClone(values), r._orig ? slot : _base ?? null);
					}
				});
				if (err) status(err, "bad");
			},
		}, "Duplicate") : null,
		h("button", {
			type: "button", onclick: () => {
				const rows = targets();
				if (!rows.length) return status("Select rows to delete first (the check boxes, or a cell).", "warn");
				if (rows.length > 1 && !confirm(`Delete ${rows.length} ${part.title.toLowerCase()}?`)) return;
				const err = change(() => {
					for (const r of rows) deleteEntry(m(), kind, r);
				});
				if (err) status(`Cannot delete: ${err}`, "bad");
			},
		}, "Delete"),
		part.reorder ? h("button", { type: "button", onclick: () => move(kind, targets(), -1) }, "Move up") : null,
		part.reorder ? h("button", { type: "button", onclick: () => move(kind, targets(), 1) }, "Move down") : null,
		h("span", { class: "muted count-note" }, `${list.length} of ${maxOf(kind)}`),
		filter,
	);
	const section = h("section", { class: "part", "data-part": id },
		h("h2", {}, part.title),
		h("p", { class: "muted" }, part.help),
		actions,
		grid.el,
		part.members ? h("div", { class: "members", id: `members-${id}` }) : null,
	);
	if (part.members) queueMicrotask(() => renderMembers());
	return section;
}

function newName(part, list) {
	const base = { channels: "Channel", zones: "Zone", contacts: "Contact", groupLists: "Group list", scanLists: "Scan list", roamingChannels: "Roaming", roamingZones: "Roam zone", radioIds: "My ID" }[part.kind];
	for (let i = list.length + 1; ; i++) if (!list.some((e) => e.name === `${base} ${i}`)) return `${base} ${i}`;
}

function move(kind, rows, dir) {
	if (!rows.length) return status("Select the zones to move first.", "warn");
	change(() => {
		const list = m()[kind];
		const idx = rows.map((r) => list.indexOf(r)).sort((a, b) => (dir < 0 ? a - b : b - a));
		for (const i of idx) {
			const j = i + dir;
			if (j < 0 || j >= list.length || rows.includes(list[j])) continue;
			[list[i], list[j]] = [list[j], list[i]];
		}
	});
}

// The member editor of the selected zone, scan list, group list or roaming zone.
function renderMembers() {
	const [, , parts] = TABS.find(([id]) => id === state.tab);
	for (const id of parts) {
		const part = PARTS[id];
		const box = document.getElementById(`members-${id}`);
		if (!part.members || !box) continue;
		const list = m()[part.kind];
		let sel = state.selected[id];
		// after an undo the selected entry is another object: find it again
		if (sel && !list.includes(sel)) sel = list.find((e) => (e.id ?? e.slot) === (sel.id ?? sel.slot));
		if (!sel) sel = list[0];
		state.selected[id] = sel;
		if (!sel) {
			box.replaceChildren();
			continue;
		}
		const pool = m()[part.members.kind].filter(part.members.filter ?? (() => true));
		const label = (slot) => {
			const e = m()[part.members.kind].find((x) => x.slot === slot);
			return e ? `${slot + 1}: ${e.name}` : `(unused #${slot + 1})`;
		};
		const ol = h("ol", { class: "member-list" },
			...sel.members.map((slot, i) => h("li", {},
				h("span", {}, label(slot)),
				h("button", { type: "button", class: "small", title: "Move up", "aria-label": "Move up", disabled: i === 0, onclick: () => memberEdit(sel, (a) => a.splice(i - 1, 0, a.splice(i, 1)[0])) }, "↑"),
				h("button", { type: "button", class: "small", title: "Move down", "aria-label": "Move down", disabled: i === sel.members.length - 1, onclick: () => memberEdit(sel, (a) => a.splice(i + 1, 0, a.splice(i, 1)[0])) }, "↓"),
				h("button", { type: "button", class: "small", title: "Remove", "aria-label": "Remove", onclick: () => memberEdit(sel, (a) => a.splice(i, 1)) }, "✕"),
			)),
		);
		const search = h("input", { type: "search", placeholder: "Filter", "aria-label": "Filter the list to add from" });
		const picker = h("select", { multiple: true, size: 12, class: "member-pick", "aria-label": "Entries to add" });
		const fill = () => {
			const f = search.value.toLowerCase();
			picker.replaceChildren(...pool.filter((e) => !sel.members.includes(e.slot) && `${e.slot + 1}: ${e.name}`.toLowerCase().includes(f))
				.map((e) => h("option", { value: String(e.slot) }, `${e.slot + 1}: ${e.name}`)));
		};
		search.addEventListener("input", fill);
		fill();
		const add = () => {
			const slots = [...picker.selectedOptions].map((o) => Number(o.value));
			if (!slots.length) return;
			if (sel.members.length + slots.length > part.members.max) return status(`At most ${part.members.max} entries fit.`, "warn");
			memberEdit(sel, (a) => a.push(...slots));
		};
		picker.addEventListener("dblclick", add);
		box.replaceChildren(
			h("div", { class: "member-col" }, h("h3", {}, `${part.members.label}: ${sel.name || "(no name)"}`), sel.members.length ? ol : h("p", { class: "muted" }, "Empty.")),
			h("div", { class: "member-col" }, h("h3", {}, "Add"), search, picker, h("button", { type: "button", onclick: add }, "Add selected")),
		);
	}
}

function memberEdit(entry, fn) {
	change(() => {
		const copy = [...entry.members];
		fn(copy);
		entry.members = copy;
	});
}

function radioForm() {
	const s = m().settings;
	const field = (label, input, note) => h("label", { class: "field" }, h("span", {}, label), input, note ? h("small", { class: "muted" }, note) : null);
	const text = (key, check) => {
		const input = h("input", { type: "text", value: s[key], maxlength: 16, spellcheck: "false" });
		input.addEventListener("change", () => {
			const err = check(input.value) ?? change(() => void (s[key] = input.value));
			if (err) {
				status(err, "bad");
				input.value = s[key];
			}
		});
		return input;
	};
	const pick = (key, options) => {
		const sel = h("select", {}, ...options.map(([v, t], i) => h("option", { value: String(i), selected: v === s[key] }, t)));
		sel.addEventListener("change", () => change(() => void (s[key] = options[sel.selectedIndex][0])));
		return sel;
	};
	const number = h("input", { type: "text", value: String(s.primaryNumber), inputmode: "numeric" });
	number.addEventListener("change", () => {
		const n = parseInteger(number.value);
		const err = dmrIdError(n) ?? change(() => void (s.primaryNumber = n));
		if (err) {
			status(err, "bad");
			number.value = String(s.primaryNumber);
		}
	});
	const auto = h("input", { type: "checkbox", checked: s.autoRoam });
	auto.addEventListener("change", () => change(() => void (s.autoRoam = auto.checked)));
	const zones = m().zones.map((z) => [z.id, z.name || "(no name)"]);
	const roam = [[null, "—"], ...m().roamingZones.map((z) => [z.slot, z.name || `#${z.slot + 1}`])];
	const meta = state.base?.meta ?? {};
	return h("section", { class: "part" },
		h("h2", {}, "Radio"),
		h("p", { class: "muted" },
			meta.model ? `Read from ${meta.source ?? "a radio"}: ${meta.model}, firmware version ${meta.version ?? "?"}.` : "Opened from a file.",
			" Other settings stay as the radio has them."),
		h("div", { class: "form-grid" },
			field("Startup text, line 1", text("intro1", nameError)),
			field("Startup text, line 2", text("intro2", nameError)),
			field("Primary radio ID", number, "The ID the radio's own settings show"),
			field("Primary ID name", text("primaryName", nameError)),
			field("Zone on side A", pick("zoneA", zones)),
			field("Zone on side B", pick("zoneB", zones)),
			field("Default roaming zone", pick("roamingZone", roam)),
			h("label", { class: "field check" }, auto, h("span", {}, "Automatic roaming (DeltaMM listens for better repeaters between calls)")),
		),
	);
}

// DeltaMM's preferences record (dmm_prefs.js): the frequency offset is
// edited, the other fields shown.
function dmmPrefsForm() {
	const p = m().dmmPrefs;
	const stepHz = OFFSET_STEP_MILLI_HZ / 1000;
	const editable = p.state === "absent" || p.state === "valid" || p.replace;
	const stateNote = {
		unread: ["warn", "This codeplug holds no DeltaMM settings (an image file saved before the editor read them). Read the radio to see and change them."],
		absent: ["info", "The radio holds no DeltaMM settings record yet: DeltaMM uses its defaults. Setting the offset here creates the record with nothing else in it."],
		valid: ["ok", `The radio holds a DeltaMM settings record (${p.length} field bytes).`],
		invalid: ["bad", `The radio holds a DeltaMM settings record that DeltaMM does not accept (${p.problem}), so DeltaMM uses its defaults. It is shown, not changed.`],
	}[p.state];
	// the offset applied (whole steps), as DeltaMM shows it; the record keeps it to the hertz
	const shownValue = () => (p.offsetHz == null ? "" : String(roundOffset(p.offsetHz).milliHz / 1000));
	const offset = h("input", {
		type: "text", inputmode: "decimal", spellcheck: "false", disabled: !editable, "aria-describedby": "dmm-offset-note",
		value: shownValue(), placeholder: "the firmware's default",
	});
	offset.addEventListener("change", () => {
		const text = offset.value.trim().replace(/\s*hz$/i, "").replace(",", ".");
		let hz = null;
		if (text !== "") {
			if (!/^[+-]?\d+(\.\d+)?$/.test(text)) {
				status("The frequency offset is a number of hertz, such as 1937.5 or -250; empty for the firmware's default.", "bad");
				offset.value = shownValue();
				return;
			}
			const r = roundOffset(Number(text));
			if (r.clamped) status(`The frequency offset goes up to ${OFFSET_MAX_HZ} Hz either way; set to ${offsetText(r.hz)}.`, "warn");
			hz = r.hz;
		}
		if (hz === p.offsetHz) offset.value = shownValue();
		else change(() => void (p.offsetHz = hz));
	});
	const steps = p.offsetHz == null ? 0 : roundOffset(p.offsetHz).steps;
	const applied = p.offsetHz == null ? "Applied: the firmware's default." : `Applied: ${offsetText(p.offsetHz)} (${steps} step${Math.abs(steps) === 1 ? "" : "s"}).`;
	const reset = h("button", { type: "button", class: "small", disabled: !editable || p.offsetHz == null, onclick: () => change(() => void (p.offsetHz = null)) }, "Use the firmware's default");
	const replace = p.state === "invalid" && !p.replace
		? h("button", {
			type: "button",
			onclick: () => {
				if (confirm("Replace the DeltaMM settings record DeltaMM does not accept with a new one? Every DeltaMM setting then has its default, apart from a frequency offset you set here.")) {
					change(() => void (p.replace = true));
				}
			},
		}, "Replace with a new record")
		: null;
	const shown = DMM_FIELDS.filter((f) => f.key !== "frequencyOffset");
	return h("section", { class: "part", "data-part": "dmmPrefs" },
		h("h2", {}, "DeltaMM settings"),
		h("p", { class: "muted" },
			"Kept in the codeplug for DeltaMM only; the factory firmware ignores them. The frequency offset shifts every receive and transmit frequency, to correct a radio whose frequency reference has drifted."),
		h("p", { class: `note ${p.replace ? "warn" : stateNote[0]}` },
			p.replace ? "The record DeltaMM does not accept is replaced by a new one when written." : stateNote[1], replace ? " " : null, replace),
		h("div", { class: "form-grid" },
			h("label", { class: "field" },
				h("span", {}, "Frequency offset (Hz)"),
				offset,
				h("small", { class: "muted", id: "dmm-offset-note" },
					`${applied} Steps of ${stepHz} Hz, ${-OFFSET_MAX_HZ} to +${OFFSET_MAX_HZ} Hz; empty for the firmware's default.`),
			),
			h("div", { class: "field" }, reset),
		),
		p.state === "valid"
			? [
				h("dl", { class: "dmm-values" }, ...shown.flatMap((f) => [h("dt", {}, f.label), h("dd", {}, valueText(f.key, p.values[f.key]))])),
				h("p", { class: "muted" }, "These are set on the radio itself; the editor keeps them as they are."),
			]
			: null,
	);
}

// --- Page setup ---

function setup() {
	if (SIM) {
		$("#sim-banner").hidden = false;
		$("#serial-note").hidden = true;
	} else if (!serialSupported()) {
		$("#no-serial").hidden = false;
	}
	$("#read").addEventListener("click", readRadio);
	$("#write").addEventListener("click", writeRadio);
	$("#stop").addEventListener("click", () => state.abort?.abort());
	$("#save").addEventListener("click", saveImage);
	$("#export").addEventListener("click", exportYaml);
	$("#undo").addEventListener("click", undo);
	$("#redo").addEventListener("click", redo);
	const picker = (button, input, fn) => {
		$(button).addEventListener("click", () => $(input).click());
		$(input).addEventListener("change", (e) => {
			const f = e.target.files[0];
			e.target.value = "";
			if (f) fn(f);
		});
	};
	picker("#open", "#open-file", openImage);
	picker("#import", "#import-file", importYaml);
	document.addEventListener("keydown", (e) => {
		if (!(e.ctrlKey || e.metaKey) || e.target.closest("input, select, textarea")) return;
		if (e.key.toLowerCase() === "z" && !e.shiftKey) {
			e.preventDefault();
			undo();
		} else if (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey)) {
			e.preventDefault();
			redo();
		}
	});
	window.addEventListener("beforeunload", (e) => {
		if (state.model && changeText(changes(state.model))) e.preventDefault();
	});
	window.addEventListener("hashchange", () => location.reload());
	updateButtons();
}

setup();
