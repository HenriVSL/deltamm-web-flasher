// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// The flasher page (flash/index.html), step by step:
//   1. browser check   2. backup over the programming protocol (radio on normally):
//      a calibration backup (seconds) or a complete one with the codeplug (minutes)
//   3. choose: a DeltaMM release (slot filled from the visitor's AnyTone file, or
//      without it for testing only), the visitor's own build, or the factory firmware
//   4. update mode (PTT + PF3 at power-on), connect, identify as D878UV2
//   5. write with progress and abort   6. what to check afterwards
// flash/#sim runs everything against a simulated radio (sim.js); #sim=nak,
// #sim=silent and #sim=model try the error paths.

import { download, sha256, hexAddress, sleep } from "../bytes.js";
import { serialSupported, requestPort, SerialLink } from "../serial.js";
import {
	checkImage, checkStockFiles, extractBootProgram, fillSlot, findFactoryCdd, findSlot, identifyFactory, makeUpdateFiles,
	FACTORY_FILES, IMAGE_LOAD_ADDRESS, IMAGE_MAX_BYTES,
} from "./combiner.js";
import { UpdateClient, probeUpdateMode, EXPECTED_MODEL } from "./update.js";
import {
	CpsClient, readBackupOfKind, makeBackupFile, backupFileNameOfKind, loadBackupFile, rememberBackup, rememberedBackups,
	BACKUP_MODEL, CODEPLUG_FILE, D878UV2_PARTS, QUICK_PARTS,
} from "./backup.js";
import { SimRadio, makeSimImage, makeSimFactory, makeSimFactoryZip } from "./sim.js";
import { looksLikeZip, writeZip } from "./zip.js";
import { h, size, progressView } from "./dom.js";

const STEPS = [
	{ id: "check", title: "Check the browser" },
	{ id: "backup", title: "Back up the radio" },
	{ id: "choose", title: "Choose what to install" },
	{ id: "connect", title: "Update mode and connect" },
	{ id: "install", title: "Install" },
	{ id: "done", title: "Finished" },
];

const PART_LABELS = {
	"radio-info": "radio information",
	calibration: "calibration",
	"calibration-markers": "calibration markers",
	"system-area": "system area",
	codeplug: "codeplug",
};

const KIND_LABELS = { quick: "Calibration backup", complete: "Complete backup" };
const partBytes = (parts) => parts.reduce((n, p) => n + p.length, 0);

const NOT_IN_UPDATE_MODE =
	"The radio did not answer in update mode. If its display is lit, it is running normally: switch it off, then " +
	"switch it on while holding PTT and PF3 (the display stays dark, the red LED blinks), and connect again.";

// Page state. plan = what will be written: { kind, label, image, sha256, boot, fileStem }.
// boot: "filled" | "none" (empty slot, testing only) | "included" | "no-slot" | "factory".
const S = {
	step: "check",
	busy: false,
	error: null,
	sim: null,
	releases: [],
	releasesError: null,
	backup: null, // { backup, fileName, file, loaded }
	backupKind: "complete", // "quick" (calibration, seconds) | "complete" (everything and the codeplug, minutes)
	backupResult: null, // the last backup read, verified or not
	backupSkipped: false,
	choice: null, // "release" | "own" | "factory"
	releaseIndex: 0,
	base: null, // the DeltaMM image before its slot is filled: { image, slot, label, fileStem }
	factory: null, // the visitor's AnyTone file: { name, cdd, spi, cdi, program, entry }
	noBoot: false, // the visitor confirmed installing with the slot empty (testing only)
	plan: null,
	link: null,
	client: null,
	identity: null,
	abort: null,
	installError: null,
};

const root = document.getElementById("flasher");
const logBox = document.getElementById("log");

function log(text) {
	const t = new Date().toLocaleTimeString();
	logBox?.append(`${t}  ${text}\n`);
	if (logBox) logBox.scrollTop = logBox.scrollHeight;
}

const stepIndex = (id) => STEPS.findIndex((s) => s.id === id);

function go(step) {
	S.step = step;
	S.error = null;
	render();
	document.querySelector(".step.active")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

/// Runs an action with the page marked busy; its errors show in the current step.
async function act(fn) {
	if (S.busy) return;
	S.busy = true;
	S.error = null;
	render();
	try {
		await fn(document.getElementById("work"));
	} catch (error) {
		S.error = describeError(error);
		log(`Error: ${S.error}`);
	} finally {
		S.busy = false;
		S.abort = null;
		render();
	}
}

function describeError(error) {
	if (error?.name === "NotFoundError") return "No port was chosen.";
	if (error?.name === "SecurityError") return "The browser did not allow access to the serial port.";
	if (error?.name === "NetworkError" || /Failed to open/i.test(error?.message ?? "")) {
		return "The serial port could not be opened. Close other programs that use it (the AnyTone CPS, dmm-radio, another tab) and try again.";
	}
	return error?.message || String(error);
}

// ---------------------------------------------------------------- the radio link

async function openLink() {
	if (S.sim) {
		await sleep(200);
		return S.sim.radio.link();
	}
	const port = await requestPort();
	return SerialLink.open(port);
}

async function closeLink() {
	const link = S.link;
	S.link = null;
	S.client = null;
	S.identity = null;
	try {
		await link?.close();
	} catch {
		// Already gone.
	}
}

// ---------------------------------------------------------------- rendering

function render() {
	const current = stepIndex(S.step);
	const list = h("ol", { class: "steps" });
	STEPS.forEach((step, i) => {
		const state = i === current ? "active" : i < current ? "done" : "";
		const head = h("div", { class: "step-head" }, h("h2", {}, step.title), i < current ? summary(step.id) : null);
		const li = h("li", { class: `step ${state}` }, head);
		if (i === current) li.append(h("div", { class: "step-body" }, S.error ? h("p", { class: "note bad", role: "alert" }, S.error) : null, body(step.id)));
		list.append(li);
	});
	root.replaceChildren(S.sim ? simBanner() : "", list);
}

function summary(id) {
	const change = (step) => (S.busy || stepIndex(S.step) >= stepIndex("install") ? null : h("button", { class: "small", onclick: () => go(step) }, "Change"));
	const span = (text) => h("span", { class: "summary" }, text);
	if (id === "check") return span("Web Serial available");
	if (id === "backup") return [span(S.backup ? `${KIND_LABELS[S.backup.backup.kind] ?? "Backup"}: ${S.backup.fileName}` : "Skipped"), change("backup")];
	if (id === "choose") return [span(S.plan?.label ?? ""), change("choose")];
	if (id === "connect") return span(S.identity ? `${S.identity.model}, boot loader ${S.identity.version}` : "");
	if (id === "install") return span("Written");
	return null;
}

function body(id) {
	return { check: renderCheck, backup: renderBackup, choose: renderChoose, connect: renderConnect, install: renderInstall, done: renderDone }[id]();
}

function simBanner() {
	return h("p", { class: "sim-banner" },
		h("strong", {}, "Practice mode. "),
		"A simulated radio answers instead of a real one; nothing is sent to any serial port. ",
		h("a", { href: "./", onclick: () => setTimeout(() => location.reload()) }, "Leave practice mode"),
		" · try the errors: ",
		h("a", { href: "#sim=nak" }, "refused write"), ", ",
		h("a", { href: "#sim=silent" }, "no answer"), ", ",
		h("a", { href: "#sim=model" }, "other model"),
	);
}

const button = (label, onclick, cls = "", disabled = false) => h("button", { class: cls, onclick, disabled: disabled || S.busy }, label);
const work = (...children) => h("div", { id: "work" }, ...children);
const kv = (rows) => h("table", { class: "kv" }, rows.filter(Boolean).map(([k, v]) => h("tr", {}, h("th", {}, k), h("td", {}, v))));

/// A file input that runs @p handler(files) inside act().
function filePicker(label, accept, handler, { multiple = false } = {}) {
	const input = h("input", {
		type: "file",
		accept,
		multiple,
		disabled: S.busy,
		onchange: () => {
			const files = [...input.files];
			input.value = ""; // so choosing the same file again (after fixing something) fires again
			if (files.length) act(() => handler(multiple ? files : files[0]));
		},
	});
	return h("label", { class: "file-pick" }, h("span", { class: "progress-label" }, label), h("br"), input);
}

/// A dashed box: a checkbox the visitor must tick before the button works.
function confirmBox(text, buttonLabel, onConfirm, cls = "danger") {
	const btn = h("button", { class: cls, disabled: true, onclick: onConfirm }, buttonLabel);
	const box = h("input", { type: "checkbox", disabled: S.busy, onchange: () => (btn.disabled = !box.checked || S.busy) });
	return h("div", { class: "confirm-box" }, h("label", {}, box, h("span", {}, text)), h("div", { class: "actions" }, btn));
}

/// The reassurance shown in the backup and install steps.
function safetyNote() {
	return h("div", { class: "note info safety" },
		h("p", {}, h("strong", {}, "The way back to the factory firmware is always there. "),
			"The radio's own boot loader (the first 16 KB of its MCU flash, which provides update mode) is never written, neither by this page nor by DeltaMM. ",
			"So update mode (hold ", h("strong", {}, "PTT + PF3"), " while switching the radio on) always remains, and from it you can install the factory firmware again."),
		h("p", {}, "Calibration and radio information live in the radio's separate data flash. Installing firmware does not touch them; a backup protects them against anything else (a faulty tool, a repair, a mistake)."),
	);
}

// ---------------------------------------------------------------- 1. browser check

function renderCheck() {
	const checks = [
		[S.sim || serialSupported(), "Web Serial",
			"This browser cannot talk to serial ports. Use Chrome or Edge (version 89 or newer) on a desktop computer; Firefox, Safari and mobile browsers do not have Web Serial."],
		[window.isSecureContext, "Secure page (https:// or localhost)", "Web Serial only works on https:// pages and on http://localhost. Open the page through one of those."],
		[!!globalThis.crypto?.subtle && typeof DecompressionStream !== "undefined", "SHA-256 and zip unpacking",
			"This browser is too old: it cannot check SHA-256 sums or unpack zip files. Update it."],
	];
	const ok = checks.every(([pass]) => pass);
	return [
		h("ul", { class: "checks" }, checks.map(([pass, name, help]) => h("li", {}, pass ? "✓ " : "✗ ", h("strong", {}, name), pass ? "" : h("div", { class: "note bad" }, help)))),
		ok ? null : h("p", { class: "muted" }, "You can still look through the steps in the ", h("a", { href: "#sim" }, "practice mode"), "."),
		h("p", {}, "You need the radio's USB programming cable. Charge the battery first: an install takes a few minutes and must not be cut by a flat battery."),
		h("div", { class: "actions" }, button("Continue", () => go("backup"), "primary", !ok)),
	];
}

// ---------------------------------------------------------------- 2. backup

function renderBackup() {
	const remembered = Object.entries(rememberedBackups());
	const result = S.backupResult;
	const kind = (value, title, text) =>
		h("label", { class: "choice" },
			h("input", { type: "radio", name: "backup-kind", value, checked: S.backupKind === value, disabled: S.busy, onchange: () => { S.backupKind = value; render(); } }),
			h("strong", {}, title), h("span", { class: "small muted" }, text));
	return [
		safetyNote(),
		h("p", {}, "The radio keeps data that is unique to it: the RF calibration, the radio information (model, band limits, serial number) and the rest of its system area. Installing firmware does not write these, but if they are ever lost, only a backup brings them back."),
		h("div", { class: "choices" },
			kind("quick", "Calibration backup (seconds)",
				`Radio information, calibration and its markers (${size(partBytes(QUICK_PARTS))}). Like \`dmm-radio backup --quick\`. Enough to restore what makes this radio unique.`),
			kind("complete", "Complete backup (minutes)",
				`Everything above, the whole system area (${size(partBytes(D878UV2_PARTS))} in all), and your codeplug (channels, zones, contacts, settings). The codeplug is stored in the backup as ${CODEPLUG_FILE}, an image file the codeplug editor opens.`),
		),
		h("p", {}, h("strong", {}, "Switch the radio on normally"), " (factory firmware or DeltaMM, display lit), connect the USB cable, and click the button. ",
			S.backupKind === "quick" ? "Reading takes a few seconds." : "Reading takes a few minutes (about 900 KB, then the codeplug).",
			" The radio restarts when it is done."),
		remembered.length
			? h("p", { class: "note info" }, "This browser remembers backups taken here: ",
				remembered.map(([id, b]) => `radio ${id}${b.kind ? ` (${KIND_LABELS[b.kind]?.toLowerCase() ?? b.kind})` : ""} on ${new Date(b.created).toLocaleString()} (${b.file})`).join("; "),
				". Keep those files safe; you can also load one below.")
			: null,
		work(),
		result ? backupReport(result) : null,
		h("div", { class: "actions" },
			button(S.backup ? "Back up again" : "Connect and back up", () => act(doBackup), S.backup ? "" : "primary"),
			S.backup ? button("Continue", () => go("choose"), "primary") : null,
		),
		S.backup ? null : filePicker("Or load a backup file you made earlier (it is checked):", ".zip", (file) => doLoadBackup(file)),
		S.backup ? null : confirmBox(
			"I understand that without a backup, a lost calibration or radio information cannot be restored, and I want to continue without one.",
			"Skip the backup",
			() => {
				S.backupSkipped = true;
				S.backup = null;
				log("Backup skipped");
				go("choose");
			},
		),
	];
}

function backupReport({ backup, fileName, file, loaded }) {
	const ok = backup.verified;
	const cp = backup.codeplug;
	const cpName = fileName.replace(/\.zip$/i, "") + "-codeplug.d878img";
	return h("div", { class: `note ${ok ? "ok" : "bad"}` },
		h("strong", {}, ok ? (loaded ? "Backup file checked." : "Backup saved.") : "The backup did not pass its checks."),
		kv([
			["Kind", backup.kind === "quick" ? "Calibration backup (radio information and calibration; no system area, no codeplug)" : "Complete backup (radio information, calibration, system area)"],
			["Radio", `${backup.identity.model}, firmware ${backup.identity.version}`],
			["Radio id", backup.radioId],
			["Taken", backup.created.toLocaleString()],
			["File", fileName],
			backup.kind === "complete" ? ["Codeplug", cp ? `${CODEPLUG_FILE} in the backup, ${cp.rows} rows (${size(cp.rows * 16)})` : "not in this backup"] : null,
			backup.problems.length ? ["Problems", backup.problems.join("; ")] : null,
			backup.warnings.length ? ["Warnings", backup.warnings.join("; ")] : null,
		]),
		ok ? h("p", {}, loaded ? "" : "Your browser saved the file to its downloads folder. Keep it somewhere safe. It unpacks into dmm-radio's backup folder, too.") : h("p", {}, "Try again; if it keeps failing, the backup cannot be trusted."),
		cp ? h("p", {}, "Your codeplug is inside the backup as ", h("code", {}, CODEPLUG_FILE),
			": the ", h("a", { href: "../codeplug/" }, "codeplug editor"), " opens it with Open image (unpack the zip first, or download the image alone here).") : null,
		file || cp
			? h("div", { class: "actions" },
				file ? button("Download it again", () => download(fileName, file, "application/zip")) : null,
				cp ? button("Download the codeplug image (.d878img)", () => download(cpName, cp.bytes)) : null)
			: null,
	);
}

async function doBackup(area) {
	S.backup = null;
	S.backupResult = null;
	const link = await openLink();
	const client = new CpsClient(link);
	let entered = false;
	try {
		log("Backup: entering programming mode");
		try {
			await client.enter();
		} catch (e) {
			throw new Error(`${e.message}. Is the radio switched on normally, with its display lit? In update mode (red LED blinking) it cannot be backed up.`);
		}
		entered = true;
		const identity = await client.identify();
		log(`Backup: ${identity.model}, firmware ${identity.version}`);
		if (identity.model !== BACKUP_MODEL) throw new Error(`The radio reports model "${identity.model}". This page backs up and flashes only the AT-D878UVII (${BACKUP_MODEL}).`);
		const kind = S.backupKind;
		const progress = progressView("Reading");
		const codeplugProgress = progressView("Reading the codeplug");
		S.abort = new AbortController();
		const stop = h("div", { class: "actions" }, h("button", { onclick: () => S.abort?.abort() }, "Stop"));
		area.replaceChildren(progress.el, stop);
		log(`Backup: ${KIND_LABELS[kind].toLowerCase()}`);
		const backup = await readBackupOfKind(client, identity, {
			kind,
			source: S.sim ? "practice radio" : "radio",
			onPart: (name) => {
				if (name === "codeplug") area.replaceChildren(progress.el, codeplugProgress.el, stop);
				else progress.setLabel(`Reading the ${PART_LABELS[name] ?? name}`);
				log(`Backup: reading ${name}`);
			},
			onProgress: progress.update,
			onCodeplugProgress: codeplugProgress.update,
			signal: S.abort.signal,
		});
		if (backup.codeplug) log(`Backup: codeplug ${backup.codeplug.rows} rows`);
		for (const w of backup.warnings) log(`Backup warning: ${w}`);
		entered = false;
		await client.leave().catch((e) => log(`Backup: ${e.message} (the data is complete)`));
		const file = await makeBackupFile(backup);
		const fileName = backupFileNameOfKind(backup);
		download(fileName, file, "application/zip");
		rememberBackup(backup, fileName);
		S.backupResult = { backup, fileName, file };
		log(`Backup: ${backup.verified ? "verified" : "NOT verified"}, saved as ${fileName}`);
		if (backup.verified) {
			S.backup = S.backupResult;
			S.backupSkipped = false;
		}
	} catch (e) {
		if (entered) await client.leave().catch(() => {});
		if (/failed: timeout/.test(e.message)) {
			throw new Error(`${e.message}. The radio stopped answering. If it runs DeltaMM, it may not answer reads of the system area: try the calibration backup, back up with the factory firmware, or load an earlier backup.`);
		}
		if (/stopped by you/.test(e.message)) throw new Error("Backup stopped by you. Nothing was saved.");
		throw e;
	} finally {
		await link.close();
	}
}

async function doLoadBackup(file) {
	const backup = await loadBackupFile(file);
	S.backupResult = { backup, fileName: file.name, file: null, loaded: true };
	log(`Backup file ${file.name}: ${backup.verified ? "verified" : "not verified: " + backup.problems.join("; ")}`);
	if (!backup.verified) throw new Error(`${file.name} did not pass its checks: ${backup.problems.join("; ")}.`);
	S.backup = S.backupResult;
	S.backupSkipped = false;
}

// ---------------------------------------------------------------- 3. choose

function renderChoose() {
	const releases = availableReleases();
	const choice = (value, title, text, disabled = false) =>
		h("label", { class: "choice" },
			h("input", { type: "radio", name: "choice", value, checked: S.choice === value, disabled: disabled || S.busy, onchange: () => choose(value) }),
			h("strong", {}, title), h("span", { class: "small muted" }, text));
	return [
		h("div", { class: "choices" },
			choice("release", "DeltaMM release", releases.length ? `Published images: ${releases.map((r) => r.version).join(", ")}.` : S.releasesError ?? "No release is published on this site yet. Use your own build.", !releases.length),
			choice("own", "My own build", "A DeltaMM image (.bin) you built yourself."),
			choice("factory", "Factory firmware", "AnyTone's firmware, to go back. The release .zip or its .CDD file."),
		),
		S.choice === "release" ? chooseRelease(releases) : null,
		S.choice === "own" ? chooseOwn() : null,
		S.choice === "factory" ? chooseFactory() : null,
		S.base?.slot.state === "empty" ? chooseBootProgram() : null,
		work(),
		S.plan ? planReport() : null,
	];
}

function availableReleases() {
	return S.sim ? [S.sim.release, ...S.releases] : S.releases;
}

function choose(value) {
	S.choice = value;
	S.base = null;
	S.plan = null;
	S.noBoot = false;
	S.error = null;
	render();
}

function chooseRelease(releases) {
	const select = h("select", { disabled: S.busy, onchange: () => (S.releaseIndex = Number(select.value)) },
		releases.map((r, i) => h("option", { value: String(i), selected: i === S.releaseIndex }, `DeltaMM ${r.version} (${r.date})`)));
	const r = releases[S.releaseIndex] ?? releases[0];
	return h("div", {},
		h("div", { class: "actions" }, select, button("Get this release", () => act(() => loadRelease(releases[Number(select.value)])), S.base ? "" : "primary")),
		r?.notes ? h("p", { class: "small" }, r.notes) : null,
		r?.commit ? h("p", { class: "small" }, "Source: ", h("a", { href: r.commit }, r.commit)) : null,
		S.base ? h("p", { class: "note ok" }, `✓ ${S.base.label}: ${size(S.base.image.length)}, size and SHA-256 match the release list, boot slot empty.`) : null,
	);
}

function chooseOwn() {
	return h("div", {},
		filePicker("Your DeltaMM image (.bin):", ".bin,.BIN", (file) => loadOwn(file)),
		S.base ? h("p", { class: "note ok" }, `✓ ${S.base.label}: ${size(S.base.image.length)}, ${S.base.slot.message}.`) : null,
		S.base?.slot.state === "missing"
			? h("p", { class: "note warn" }, "This image has no boot slot (a build from before the slot existed, or not a DeltaMM image). It is installed as it is; whether receive audio and DMR work depends on how it was built.")
			: null,
	);
}

function chooseFactory() {
	return h("div", {},
		filePicker("AnyTone's D878UVII firmware: the release .zip as downloaded, or the .CDD file (with its .spi and .CDI if you have them):",
			".zip,.CDD,.cdd,.spi,.SPI,.CDI,.cdi", (files) => loadFactoryPlan(files), { multiple: true }),
		S.sim ? h("div", { class: "actions" }, button("Use the simulated AnyTone .zip", () => act(() => loadFactoryPlan(simFactoryFile())))) : null,
	);
}

function chooseBootProgram() {
	const f = S.factory;
	return h("div", { class: "card" },
		h("h3", {}, "Add the baseband boot program"),
		h("p", {}, "The radio's baseband chip (SCT3258) carries both DMR and FM receive audio, and it needs a 2 KB boot program at every start. It belongs to AnyTone, so it is not on this site: the page takes it from AnyTone's firmware file on your computer and adds it to the image here in the browser. Nothing is uploaded."),
		h("p", { class: "small muted" }, `Works with: ${FACTORY_FILES.map((x) => x.name).join(", ")}. Choose the release .zip as downloaded from AnyTone, or the .CDD file from it.`),
		f?.program
			? h("p", { class: "note ok" }, `✓ Boot program taken from ${f.entry.name} (${f.name}), SHA-256 checked.`)
			: [
				filePicker("Your AnyTone firmware file:", ".zip,.CDD,.cdd,.spi,.SPI,.CDI,.cdi", (files) => loadFactoryForSlot(files), { multiple: true }),
				S.sim ? h("div", { class: "actions" }, button("Use the simulated AnyTone .zip", () => act(() => loadFactoryForSlot(simFactoryFile())))) : null,
				S.noBoot
					? h("p", { class: "note bad" }, "Installing without the boot program, for testing only: the radio will have no receive audio, neither DMR nor FM. Choose an AnyTone file above to add the boot program after all.")
					: confirmBox(
						"For testing only: I understand that without the boot program the radio has no receive audio at all, neither DMR nor FM (FM audio also passes through the baseband chip; only beeps are heard), until I install an image with the boot program.",
						"Install without the boot program (testing only)",
						() => act(async () => {
							S.noBoot = true;
							log("Chosen: no boot program (testing only, no receive audio)");
							await buildPlan();
						}),
					),
			],
	);
}

function planReport() {
	const p = S.plan;
	const boot = {
		filled: "added from your AnyTone file",
		none: "not included: testing only, NO receive audio (neither DMR nor FM)",
		included: "already in the image",
		"no-slot": "no boot slot in this image",
		factory: "factory firmware",
	}[p.boot];
	const stock = S.factory?.spi && S.factory?.cdi && !checkStockFiles({ image: S.factory.cdd, spi: S.factory.spi, cdi: S.factory.cdi }) ? S.factory : null;
	return h("div", { class: "note ok" },
		h("strong", {}, "Ready to install"),
		kv([
			["Firmware", p.label],
			["Size", `${size(p.image.length)} (${p.image.length} bytes), written to ${hexAddress(IMAGE_LOAD_ADDRESS)}`],
			["SHA-256", h("code", {}, p.sha256)],
			["Baseband boot program", boot],
		]),
		p.kind === "factory"
			? null
			: h("div", { class: "actions" },
				button("Download the combined image (.bin)", () => download(`${p.fileStem}.bin`, p.image)),
				stock ? button("Download files for dmm-radio flash (.zip)", () => downloadUpdateFiles(p, stock)) : null,
			),
		p.kind === "factory" ? null : h("p", { class: "small muted" }, stock
			? "The .bin is the image this page writes. The .zip has it as a .CDD with matching .spi and .CDI, for `dmm-radio flash`. Keep both to yourself: they contain AnyTone's boot program."
			: "The .bin is the image this page writes; `dmm-radio prepare` turns it into files for `dmm-radio flash`. Keep it to yourself if it contains AnyTone's boot program."),
		h("div", { class: "actions" }, button("Continue", () => go("connect"), "primary")),
	);
}

function downloadUpdateFiles(plan, stock) {
	const files = makeUpdateFiles({ image: stock.cdd, spi: stock.spi, cdi: stock.cdi }, plan.image);
	download(`${plan.fileStem}.zip`, writeZip([
		{ name: `${plan.fileStem}.CDD`, data: files.image },
		{ name: `${plan.fileStem}.spi`, data: files.spi },
		{ name: `${plan.fileStem}.CDI`, data: files.cdi },
	]), "application/zip");
}

async function loadRelease(release) {
	S.base = null;
	S.plan = null;
	let image;
	if (release.sim) {
		image = S.sim.releaseImage;
	} else {
		if (!/^firmware\/d878uv2\/[A-Za-z0-9._+-]+\.bin$/.test(release.file ?? "")) throw new Error(`the release list names an unexpected file "${release.file}"`);
		log(`Downloading ${release.file}`);
		const response = await fetch(new URL(`../${release.file}`, location.href), { cache: "no-cache" });
		if (!response.ok) throw new Error(`Could not download ${release.file} (HTTP ${response.status}).`);
		image = new Uint8Array(await response.arrayBuffer());
	}
	if (image.length !== release.size) throw new Error(`The downloaded image is ${image.length} bytes, the release list says ${release.size}. Reload the page and try again.`);
	if ((await sha256(image)) !== release.sha256) throw new Error("The downloaded image's SHA-256 does not match the release list. Reload the page and try again.");
	const slot = findSlot(image);
	if (slot.state !== "empty") throw new Error(`The published image cannot be used: ${slot.message}.`);
	const problem = checkImage(image);
	if (problem) throw new Error(`The published image fails the image check: ${problem}.`);
	S.base = { image, slot, label: `DeltaMM ${release.version}`, fileStem: `DeltaMM_${release.version}` };
	log(`${S.base.label}: ${image.length} bytes, SHA-256 verified, boot slot empty at offset 0x${slot.offset.toString(16)}`);
	await buildPlan();
}

async function loadOwn(file) {
	S.base = null;
	S.plan = null;
	if (file.size > IMAGE_MAX_BYTES) throw new Error(`${file.name} is ${size(file.size)}, more than fits below the radio data (${size(IMAGE_MAX_BYTES)}).`);
	const image = new Uint8Array(await file.arrayBuffer());
	if (looksLikeZip(image)) throw new Error(`${file.name} is a zip file. Choose the firmware image (.bin) itself.`);
	const problem = checkImage(image);
	if (problem) throw new Error(`${file.name}: ${problem}. Is this a firmware image for the D878UVII?`);
	const slot = findSlot(image);
	if (slot.state === "several" || slot.state === "invalid") throw new Error(`${file.name}: ${slot.message}. The page does not install an image with a broken boot slot.`);
	if (await identifyAny(image)) throw new Error(`${file.name} is AnyTone's factory firmware. Choose "Factory firmware" to install it.`);
	// checkImage() only looks at the vector table, so an image without the
	// boot slot could be firmware for another radio with the same load address.
	if (slot.state === "missing" &&
		!confirm(`${file.name} has no boot slot, so this page cannot tell which radio it is for. Install it only if you are sure it is DeltaMM built for the AT-D878UVII. Continue?`)) {
		throw new Error(`${file.name}: not installed (no boot slot to identify it).`);
	}
	S.base = { image, slot, label: file.name, fileStem: file.name.replace(/\.[^.]*$/, "") };
	log(`${file.name}: ${image.length} bytes, ${slot.message}`);
	await buildPlan();
}

/// The CDD's factory entry and boot program, from the real table or (practice mode) the simulated one.
async function cutProgram(cdd) {
	const options = S.sim && (await identifyFactory(cdd, { factories: S.sim.factory.factories })) ? { factories: S.sim.factory.factories, programSha256: S.sim.factory.programSha256 } : {};
	const { program, factory } = await extractBootProgram(cdd, options);
	return { program, entry: factory };
}

async function identifyAny(cdd) {
	return (await identifyFactory(cdd)) ?? (S.sim ? await identifyFactory(cdd, { factories: S.sim.factory.factories }) : null);
}

async function loadFactoryForSlot(files) {
	S.factory = null;
	const found = await findFactoryCdd(files);
	log(`Factory file: ${found.name}${found.spi && found.cdi ? " with .spi and .CDI" : ""}`);
	let cut;
	try {
		cut = await cutProgram(found.cdd);
	} catch (e) {
		throw new Error(`${found.name}: ${e.message}. Download one of these from AnyTone and choose its .zip or .CDD.`);
	}
	S.factory = { ...found, ...cut };
	S.noBoot = false;
	log(`Boot program taken from ${cut.entry.name}`);
	await buildPlan();
}

async function loadFactoryPlan(files) {
	S.plan = null;
	const found = await findFactoryCdd(files);
	const entry = await identifyAny(found.cdd);
	const haveSet = found.spi && found.cdi;
	const stockProblem = haveSet ? checkStockFiles({ image: found.cdd, spi: found.spi, cdi: found.cdi }) : "the .spi and .CDI files are missing";
	if (!entry && stockProblem) {
		throw new Error(`${found.name} is not a factory version this page knows, and ${stockProblem}, so it cannot be confirmed as D878UVII firmware. Choose the AnyTone release .zip, or the .CDD together with its .spi and .CDI.`);
	}
	if (haveSet && stockProblem) throw new Error(`${found.name}: ${stockProblem}.`);
	const problem = checkImage(found.cdd);
	if (problem) throw new Error(`${found.name}: ${problem}.`);
	S.factory = { ...found, entry, program: null };
	S.plan = {
		kind: "factory",
		label: entry ? `AnyTone ${entry.name} (${found.name})` : `${found.name} (D878UVII firmware set, not a version this page knows)`,
		image: found.cdd,
		sha256: await sha256(found.cdd),
		boot: "factory",
		fileStem: found.name.replace(/\.[^.]*$/, ""),
	};
	log(`Plan: ${S.plan.label}, ${found.cdd.length} bytes`);
}

/// Works out the image to write from S.base, S.factory and S.noBoot.
async function buildPlan() {
	S.plan = null;
	const base = S.base;
	if (!base) return;
	let image = base.image;
	let boot;
	let suffix = "";
	if (base.slot.state === "empty") {
		if (S.factory?.program) {
			image = fillSlot(base.image, S.factory.program);
			boot = "filled";
			suffix = "_with_boot";
			if (findSlot(image).state !== "filled") throw new Error("Internal error: the boot slot did not check out after filling it.");
		} else if (S.noBoot) {
			boot = "none";
			suffix = "_no_boot_TESTING";
		} else {
			return; // waiting for the AnyTone file or the testing-only confirmation
		}
	} else {
		boot = base.slot.state === "filled" ? "included" : "no-slot";
	}
	const problem = checkImage(image);
	if (problem) throw new Error(`The image fails the image check: ${problem}.`);
	S.plan = { kind: S.choice, label: base.label + (boot === "none" ? " without the boot program (testing only)" : boot === "filled" ? " with the boot program" : ""), image, sha256: await sha256(image), boot, fileStem: base.fileStem + suffix };
	log(`Plan: ${S.plan.label}, ${image.length} bytes, SHA-256 ${S.plan.sha256}`);
}

function simFactoryFile() {
	return new File([makeSimFactoryZip(S.sim.factory)], "D878UVII SIMULATED release.zip");
}

// ---------------------------------------------------------------- 4. update mode and connect

function renderConnect() {
	return [
		h("ol", {},
			h("li", {}, "Switch the radio ", h("strong", {}, "off"), ". Leave the USB cable connected."),
			h("li", {}, "Hold ", h("strong", {}, "PTT"), " and ", h("strong", {}, "PF3"), " (the top key) and switch the radio on. Keep holding them for a second."),
			h("li", {}, "The display stays ", h("strong", {}, "dark"), " and the ", h("strong", {}, "red LED blinks"), ": the radio is in update mode."),
			h("li", {}, "Click Connect and choose the radio's port (USB serial, 28e9:018a)."),
		),
		h("p", { class: "small muted" }, "PTT and PF1 is a different start-up (\"Initialize the radio?\"): press Exit there and start again. The boot loader itself is never written, so a radio in update mode can always be flashed again."),
		S.sim
			? h("div", { class: "actions" }, h("span", { class: "small" }, `Simulated radio: ${{ normal: "switched on normally", update: "in update mode", off: "off" }[S.sim.radio.state]}.`),
				button("Simulate: switch on in update mode", () => { S.sim.radio.powerOn("update"); render(); }),
				button("Simulate: switch on normally", () => { S.sim.radio.powerOn("normal"); render(); }))
			: null,
		work(),
		h("div", { class: "actions" },
			button("Connect", () => act(doConnect), "primary"),
			!S.sim && S.error && navigator.serial ? button("Wait for the radio to appear", () => act(doWait)) : null,
			button("Back", () => go("choose")),
		),
	];
}

async function doConnect() {
	if (S.link?.closed) await closeLink();
	if (!S.link) S.link = await openLink();
	log("Asking the radio whether it is in update mode");
	if (!(await probeUpdateMode(S.link))) {
		await closeLink();
		throw new Error(NOT_IN_UPDATE_MODE);
	}
	await identifyAndContinue();
}

/// After a refused connect: waits for a radio the page may use to appear (it
/// re-appears on USB when switched on in update mode) and connects to it.
async function doWait(area) {
	const controller = new AbortController();
	area.replaceChildren(h("p", {}, "Waiting up to 2 minutes for the radio. Switch it off, then on holding PTT and PF3."), h("div", { class: "actions" }, h("button", { onclick: () => controller.abort() }, "Stop waiting")));
	const port = await new Promise((resolve, reject) => {
		const timer = setTimeout(() => done(null, new Error("No radio appeared within 2 minutes.")), 120000);
		const onConnect = (event) => done(event.target);
		const done = (value, error) => {
			clearTimeout(timer);
			navigator.serial.removeEventListener("connect", onConnect);
			error ? reject(error) : resolve(value);
		};
		navigator.serial.addEventListener("connect", onConnect);
		controller.signal.addEventListener("abort", () => done(null, new Error("Stopped waiting.")));
	});
	log("A radio appeared");
	await sleep(1000); // let it settle
	await closeLink();
	S.link = await SerialLink.open(port);
	if (!(await probeUpdateMode(S.link, { attempts: 6 }))) {
		await closeLink();
		throw new Error(NOT_IN_UPDATE_MODE);
	}
	await identifyAndContinue();
}

async function identifyAndContinue() {
	const client = new UpdateClient(S.link);
	const identity = await client.identify();
	log(`Update mode: model ${identity.model}, boot loader ${identity.version}`);
	if (identity.model !== EXPECTED_MODEL) {
		await closeLink();
		throw new Error(`The radio reports the model "${identity.model}", not ${EXPECTED_MODEL}. This page installs firmware only on the AT-D878UVII. Nothing was written.`);
	}
	S.client = client;
	S.identity = identity;
	S.installError = null;
	S.step = "install";
}

// ---------------------------------------------------------------- 5. install

function renderInstall() {
	const p = S.plan;
	return [
		safetyNote(),
		kv([
			["Radio", `${S.identity?.model}, boot loader ${S.identity?.version}`],
			["Firmware", p.label],
			["Size", `${size(p.image.length)}, to ${hexAddress(IMAGE_LOAD_ADDRESS)}`],
			["SHA-256", h("code", {}, p.sha256)],
			["Backup", S.backup ? S.backup.fileName : "skipped"],
		]),
		S.installError
			? h("div", { class: "note bad" },
				h("p", {}, h("strong", {}, "The install stopped. "), S.installError),
				h("p", {}, "The boot loader is never written, so the radio stays in update mode (dark display, red LED). Try again with this image, or install the factory firmware. If the radio was switched off meanwhile, switch it on in update mode again first."),
				h("div", { class: "actions" }, button("Try again", () => act(retry), "primary"), button("Choose other firmware", () => { closeLink(); go("choose"); })))
			: [
				h("p", {}, "Keep the cable connected and do not switch the radio off while the install runs. It takes a minute or two."),
				work(),
				h("div", { class: "actions" }, button(`Install ${p.label}`, () => act(doInstall), "primary")),
			],
	];
}

async function retry() {
	S.installError = null;
	S.step = "connect";
	await doConnect();
}

async function doInstall(area) {
	const p = S.plan;
	// Last checks before anything is written.
	if (S.identity?.model !== EXPECTED_MODEL || !S.client) throw new Error("The radio is not connected in update mode. Go back and connect again.");
	const problem = checkImage(p.image);
	if (problem) throw new Error(`The image fails the image check: ${problem}.`);
	if ((await sha256(p.image)) !== p.sha256) throw new Error("The image changed after it was checked. Choose it again.");

	const progress = progressView(`Writing ${p.label}`);
	S.abort = new AbortController();
	const stop = h("button", {
		class: "danger",
		onclick: () => {
			if (confirm("Stop the install? The radio is left with an incomplete image and stays in update mode until you install firmware again (this page, or the factory firmware).")) S.abort?.abort();
		},
	}, "Stop");
	area.replaceChildren(progress.el, h("div", { class: "actions" }, stop));
	log(`Writing ${p.image.length} bytes to ${hexAddress(IMAGE_LOAD_ADDRESS)}, SHA-256 ${p.sha256}`);
	try {
		await S.client.write(IMAGE_LOAD_ADDRESS, p.image, { onProgress: progress.update, signal: S.abort.signal });
		await S.client.finish();
	} catch (e) {
		S.installError = e.message.charAt(0).toUpperCase() + e.message.slice(1) + ".";
		log(`Install stopped: ${e.message}`);
		return;
	}
	log("Install finished; the radio starts the new firmware");
	await closeLink();
	S.step = "done";
}

// ---------------------------------------------------------------- 6. done

function renderDone() {
	const p = S.plan;
	const factory = p.kind === "factory";
	return [
		h("p", { class: "note ok" }, h("strong", {}, "Done. "), `${p.label} is installed. The radio restarts by itself with the new firmware.`),
		h("h3", {}, "What to check"),
		h("ul", {},
			h("li", {}, "The display lights up within a few seconds. If it stays dark with the red LED blinking, the radio is still in update mode: install again."),
			factory
				? h("li", {}, "The radio starts AnyTone's firmware and shows its version at start-up. Check your channels.")
				: [
					h("li", {}, "The start-up screen shows DeltaMM and its version."),
					p.boot === "none"
						? h("li", {}, "This image has no boot program: the radio has no receive audio (neither DMR nor FM, only beeps) and reports the missing boot program. Install again with your AnyTone file to add it.")
						: [
							h("li", {}, "FM: listen to a channel you know."),
							h("li", {}, "DMR: listen to a DMR channel or talkgroup you know. If the radio reports a missing boot program, install again with your AnyTone file."),
						],
				],
			h("li", {}, "Your channels and settings: open the ", h("a", { href: "../codeplug/" }, "codeplug editor"), "."),
		),
		h("p", {}, "If something is wrong, you can always go back: start this page again and choose Factory firmware."),
		S.backup ? h("p", { class: "small muted" }, `Keep your backup file ${S.backup.fileName}.`) : null,
		h("div", { class: "actions" }, button("Start over", () => location.reload())),
	];
}

// ---------------------------------------------------------------- start

async function loadReleases() {
	try {
		const response = await fetch(new URL("../data/releases.json", location.href), { cache: "no-cache" });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const list = await response.json();
		if (list.format !== 1 || !Array.isArray(list.releases)) throw new Error("unknown format");
		S.releases = list.releases;
	} catch (e) {
		S.releasesError = `The release list could not be loaded (${e.message}).`;
		log(S.releasesError);
	}
}

async function startSim(fault) {
	const radio = new SimRadio({ yieldEvery: 16 });
	if (fault === "nak") radio.refuseFrame = 2000;
	if (fault === "silent") radio.silentFrame = 2000;
	if (fault === "model") radio.bootModel = "D878UV";
	const releaseImage = makeSimImage();
	S.sim = {
		radio,
		factory: await makeSimFactory(),
		releaseImage,
		release: { version: "0.0.0-practice", date: "2026-01-01", sim: true, size: releaseImage.length, sha256: await sha256(releaseImage), notes: "A synthetic image for the practice mode: it would not run on a radio." },
	};
	log(`Practice mode${fault ? ` (${fault})` : ""}: simulated radio, switched on normally`);
	globalThis.flasherPractice = S; // for poking at the practice mode from the browser console
}

window.addEventListener("hashchange", () => location.reload());
window.addEventListener("beforeunload", (event) => {
	if (S.busy) event.preventDefault();
});

const simMatch = /^#sim(?:=(\w+))?$/.exec(location.hash);
if (simMatch) await startSim(simMatch[1] ?? "");
render();
await loadReleases();
if (!S.busy) render();
