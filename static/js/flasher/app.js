// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// The flasher page (flash/index.html), step by step:
//   1. browser check   2. backup over the programming protocol (radio on normally):
//      a calibration backup (seconds) or a complete one with the codeplug (minutes)
//   3. choose (after an optional check of what the radio runs now): a DeltaMM
//      release from GitHub (github.js: the visitor downloads the file(s) from
//      the release and picks them; the SHA-256 must match a listed asset; slot
//      filled from the visitor's AnyTone file, or without it for testing
//      only), the same with DeltaMM's loader (first install), the visitor's
//      own build (with or without the loader, unverified, under the advanced
//      options), the factory firmware, or an update over USB through DeltaMM's loader
//   update mode:
//   4. update mode (PTT + PF3 at power-on), connect, identify as D878UV2
//   5. write with progress and abort   6. what to check afterwards
//   update over USB (DeltaMM with its loader, no keys; loader.js):
//   4. connect to the running DeltaMM, restart it into the loader
//   5. select the radio in loader mode (a new USB device), upload, commit as a
//      trial or kept, restart   6. select DeltaMM again, Keep it or Go back
//   7. what to check afterwards
// flash/#sim runs everything against a simulated radio (sim.js); #sim=nak,
// #sim=silent and #sim=model try the error paths; #sim=loader starts with
// DeltaMM and its loader on the radio, #sim=cut pulls the cable during the
// upload, #sim=crash offers an update that fails at every start, #sim=offline
// cannot reach GitHub. The practice mode never uses the network: its release
// list is built in, with synthetic images.

import { download, sha256, hexAddress, sleep } from "../bytes.js";
import { serialSupported, requestPort, knownPorts, SerialLink } from "../serial.js";
import {
	checkImage, checkStockFiles, extractBootProgram, fillSlot, findFactoryCdd, findSlot, identifyFactory, makeUpdateFiles,
	FACTORY_FILES, IMAGE_LOAD_ADDRESS, IMAGE_MAX_BYTES,
} from "./combiner.js";
import { UpdateClient, probeUpdateMode, EXPECTED_MODEL } from "./update.js";
import {
	CpsClient, readBackupOfKind, makeBackupFile, backupFileNameOfKind, loadBackupFile, rememberBackup, rememberedBackups,
	BACKUP_MODEL, CODEPLUG_FILE, D878UV2_PARTS, QUICK_PARTS,
} from "./backup.js";
import {
	checkLoaderImage, checkSlotImage, checkStubImage, imageKind, makeLoaderInstallImage, readImageInfo, INSTALL_IMAGE_BYTES, SLOT_CAPACITY,
} from "./loader_images.js";
import {
	DeltaMmClient, LoaderClient, describeAppLoader, describeLoaderInfo, fallbackName, pause, probeDmm, trialBlocksUpload,
	EXPECTED_MODEL as LOADER_MODEL, RESTART_BOOT, RESTART_ROLLBACK,
} from "./loader.js";
import { KIND_TEXT, MODE_KINDS, loadReleases, matchSha256, parseReleases, parseSources, suits } from "./github.js";
import { SimRadio, makeSimImage, makeSimFactory, makeSimFactoryZip, makeSimLoaderImage, makeSimSlotImage, makeSimStub } from "./sim.js";
import { looksLikeZip, writeZip } from "./zip.js";
import { h, size, progressView } from "./dom.js";

const COMMON_STEPS = [
	{ id: "check", title: "Check the browser" },
	{ id: "backup", title: "Back up the radio" },
	{ id: "choose", title: "Choose what to install" },
];
const UPDATE_MODE_STEPS = [
	...COMMON_STEPS,
	{ id: "connect", title: "Update mode and connect" },
	{ id: "install", title: "Install" },
	{ id: "done", title: "Finished" },
];
const USB_STEPS = [
	...COMMON_STEPS,
	{ id: "app", title: "Connect to DeltaMM" },
	{ id: "loader", title: "Upload in loader mode" },
	{ id: "trial", title: "Keep it or go back" },
	{ id: "done", title: "Finished" },
];
const steps = () => (S.choice === "usb" ? USB_STEPS : UPDATE_MODE_STEPS);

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

// Page state. plan = what will be written: { kind, label, image, sha256, boot, fileStem, version }.
// base.verified: "DeltaMM <version> from <repo>, SHA-256 verified" for a file matched against GitHub's list.
// kind: "release" | "own" | "factory" (update mode, a plain image), "loader-install" (update mode,
// stub + app + loader), "usb" (an app for the loader's slot, uploaded through the loader).
// boot: "filled" | "none" (empty slot, testing only) | "included" | "no-slot" | "factory".
const S = {
	step: "check",
	busy: false,
	error: null,
	sim: null,
	releases: [], // DeltaMM releases from GitHub (github.js), newest first
	releasesError: null, // why (some of) the list could not be loaded
	releasesNotes: [], // e.g. an older list kept in this tab used because GitHub could not be reached
	releasesLoading: true,
	picked: null, // the first install with the loader: files picked so far, { key, parts: { slot, stub, loader } }
	backup: null, // { backup, fileName, file, loaded }
	backupKind: "complete", // "quick" (calibration, seconds) | "complete" (everything and the codeplug, minutes)
	backupResult: null, // the last backup read, verified or not
	backupSkipped: false,
	running: null, // what the radio runs, from "Check the radio": { kind, text, version }
	choice: null, // "release" | "loader-release" | "usb" | "own" | "own-loader" | "factory"
	usbSource: "release", // update over USB: "release" | "own"
	releaseIndex: 0,
	base: null, // the DeltaMM image before its slot is filled: { image, slot, label, fileStem, mode, stub, loader }
	factory: null, // the visitor's AnyTone file: { name, cdd, spi, cdi, program, entry }
	noBoot: false, // the visitor confirmed installing with the slot empty (testing only)
	advanced: globalThis.localStorage?.getItem?.("flasher.advanced") === "1", // own builds, plain installs, no boot program
	plan: null,
	link: null,
	client: null,
	identity: null,
	abort: null,
	installError: null,
	// Update over USB.
	usbManual: true, // commit as a trial that stays only with Keep it (else it keeps itself after 60 s)
	appInfo: null, // the running DeltaMM's information
	loaderInfo: null, // the loader's information, in loader mode
	usbError: null, // why the upload stopped
	usbResult: null, // { report, version, manual } after a commit
	usbExpect: null, // what should run after the restart: { version } or { rollback: true }
	usbOutcome: null, // how the update ended: "kept" | "trial" | "back" | "fallback"
	waiting: null, // { want: "app" | "loader", controller } while the page looks for the radio by itself
};

globalThis.flasherState = S; // for the tests, and for poking at the page from the browser console
const root = document.getElementById("flasher");
const logBox = document.getElementById("log");

function log(text) {
	const t = new Date().toLocaleTimeString();
	logBox?.append(`${t}  ${text}\n`);
	if (logBox) logBox.scrollTop = logBox.scrollHeight;
}

const stepIndex = (id) => steps().findIndex((s) => s.id === id);

function go(step) {
	stopWaiting();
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

const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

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

const WANT_NAMES = { app: "DeltaMM", loader: "DeltaMM's loader" };

// Practice mode: whether the simulated radio offers a port of kind @p want now.
function simOffers(want) {
	const r = S.sim.radio;
	return want === "loader" ? r.state === "loader" : r.state === "normal" && r.firmware !== "factory";
}

/// Asks the visitor to choose the radio's port (a user gesture: a button) and
/// checks that @p want ("app" or "loader") answers on it; @p orLoader accepts
/// the loader as well. Resolves with { kind, link, info }.
async function selectDmmPort(want, { orLoader = false } = {}) {
	stopWaiting();
	if (S.sim) {
		await sleep(200);
		for (let i = 0; i < 40 && S.sim.radio.state === "restarting"; i++) await sleep(100);
		if (orLoader && simOffers("loader")) want = "loader";
		if (!simOffers(want)) {
			throw new Error(want === "loader"
				? "No radio in loader mode to choose (simulated). Go back and restart it into the loader."
				: "No radio running DeltaMM to choose (simulated).");
		}
		S.sim.permitted.add(want);
	}
	const link = S.sim ? S.sim.radio.link() : await openChosen(await requestPort());
	let found = null;
	for (let i = 0; i < 3 && !found; i++) {
		if (i) await sleep(400);
		found = await probeDmm(link, { timeoutMs: 600 });
	}
	if (orLoader && found?.kind === "loader") want = "loader";
	if (found?.kind !== want) {
		await link.close().catch(() => {});
		if (found?.kind === "app") throw new Error("That port is DeltaMM's, not the loader's: the radio is not in loader mode (yet). Choose the port that appeared after the restart (DeltaMM loader).");
		if (found?.kind === "loader") throw new Error("That port is DeltaMM's loader: the radio has not started DeltaMM (yet). Wait until the display is lit, then choose again.");
		throw new Error(want === "loader"
			? "No answer from DeltaMM's loader on that port. Choose the port named DeltaMM loader; if the blue LED no longer blinks, the loader timed out: go back and restart into the loader again."
			: "No answer from DeltaMM on that port. If the radio runs DeltaMM, it has two ports with the same name: choose the other one. The factory firmware does not answer here.");
	}
	return { kind: want, link, info: found.info };
}

// Opens a port the visitor chose; the background search may hold it for a moment.
async function openChosen(port) {
	for (let attempt = 0; ; attempt++) {
		try {
			return await SerialLink.open(port);
		} catch (e) {
			if (attempt >= 2) throw e;
			await sleep(600);
		}
	}
}

/// Looks for @p want among the ports this site may already use (getPorts, and
/// connect events), without asking. Resolves with { link, info }, or null when
/// @p signal aborts.
async function findDmmPort(want, signal) {
	const tried = new Map(); // port -> when it last did not answer as wanted
	let woken = null;
	const onConnect = () => woken?.();
	if (!S.sim) navigator.serial?.addEventListener("connect", onConnect);
	try {
		while (!signal.aborted) {
			if (S.sim) {
				if (S.sim.permitted.has(want) && simOffers(want)) {
					const link = S.sim.radio.link();
					const found = await probeDmm(link);
					if (found?.kind === want) return { kind: want, link, info: found.info };
					await link.close();
				}
			} else {
				for (const port of await knownPorts()) {
					if (signal.aborted) break;
					if (port.readable || Date.now() - (tried.get(port) ?? 0) < 5000) continue;
					let link;
					try {
						link = await SerialLink.open(port);
					} catch {
						continue; // gone again, or busy
					}
					const found = await probeDmm(link);
					if (found?.kind === want && !signal.aborted) return { kind: want, link, info: found.info };
					tried.set(port, Date.now());
					if (!found) await link.write(new TextEncoder().encode("\n")).catch(() => {}); // a console port: end the line
					await link.close().catch(() => {});
				}
			}
			await new Promise((resolve) => {
				woken = resolve;
				pause(1000, signal).then(resolve);
			});
		}
		return null;
	} finally {
		if (!S.sim) navigator.serial?.removeEventListener("connect", onConnect);
	}
}

/// Starts looking for @p want in the background; accept() takes it when found.
function startWaiting(want) {
	stopWaiting();
	const controller = new AbortController();
	S.waiting = { want, controller };
	log(`Looking for ${WANT_NAMES[want]} on the ports this page may use`);
	findDmmPort(want, controller.signal).then(
		async (found) => {
			if (S.waiting?.controller !== controller || !found) {
				await found?.link.close();
				return;
			}
			S.waiting = null;
			log(`Found ${WANT_NAMES[want]}`);
			try {
				await accept(want, found);
			} catch (e) {
				S.error = describeError(e);
			}
			render();
		},
		(e) => {
			if (S.waiting?.controller === controller) S.waiting = null;
			S.error = describeError(e);
			render();
		},
	);
}

function stopWaiting() {
	S.waiting?.controller.abort();
	S.waiting = null;
}

/// The radio's port went away (switched off, restarted, cable pulled): on the
/// steps that wait for DeltaMM, look for it again.
function radioWentAway() {
	if (S.busy) return;
	if (S.step === "trial" || (S.step === "app" && S.appInfo)) {
		closeLink();
		S.appInfo = null;
		if (S.step === "trial") startWaiting("app");
	}
	render();
}

/// Takes a link to DeltaMM (@p want "app") or its loader as the page's link.
async function accept(want, { link, info }) {
	await closeLink();
	if (want === "loader" && info.model !== LOADER_MODEL) {
		await link.close();
		throw new Error(`The loader reports the model "${info.model}", not ${LOADER_MODEL}. This page updates only the AT-D878UVII. Nothing was written.`);
	}
	S.link = link;
	if (want === "loader") {
		S.loaderInfo = info;
		log(`Loader mode: ${describeLoaderInfo(info).join("; ")}`);
	} else {
		S.appInfo = info;
		log(`DeltaMM ${info.version}: ${describeAppLoader(info.loader)}`);
	}
}

// ---------------------------------------------------------------- rendering

function render() {
	const list = h("ol", { class: "steps" });
	const all = steps();
	const current = stepIndex(S.step);
	all.forEach((step, i) => {
		const state = i === current ? "active" : i < current ? "done" : "";
		const head = h("div", { class: "step-head" }, h("h2", {}, step.title), i < current ? summary(step.id) : null);
		const li = h("li", { class: `step ${state}` }, head);
		if (i === current) li.append(h("div", { class: "step-body" }, S.error ? h("p", { class: "note bad", role: "alert" }, S.error) : null, body(step.id)));
		list.append(li);
	});
	root.replaceChildren(S.sim ? simBanner() : "", list);
}

function summary(id) {
	const locked = () => S.busy || stepIndex(S.step) >= stepIndex(S.choice === "usb" ? "loader" : "install");
	const change = (step) => (locked() ? null : h("button", { class: "small", onclick: () => go(step) }, "Change"));
	const span = (text) => h("span", { class: "summary" }, text);
	if (id === "check") return span("Web Serial available");
	if (id === "backup") return [span(S.backup ? `${KIND_LABELS[S.backup.backup.kind] ?? "Backup"}: ${S.backup.fileName}` : "Skipped"), change("backup")];
	if (id === "choose") return [span(S.plan?.label ?? ""), change("choose")];
	if (id === "connect") return span(S.identity ? `${S.identity.model}, boot loader ${S.identity.version}` : "");
	if (id === "install") return span("Written");
	if (id === "app") return span(S.appInfo ? `DeltaMM ${S.appInfo.version}, restarted into the loader` : "");
	if (id === "loader") return span(S.usbResult ? `Uploaded and committed (${S.usbResult.manual ? "trial" : "keeps itself"})` : "");
	if (id === "trial") return span({ kept: "Kept", trial: "Still on trial", back: "Went back", fallback: "The previous image came back", unchanged: "Not updated" }[S.usbOutcome] ?? "");
	return null;
}

function body(id) {
	return {
		check: renderCheck, backup: renderBackup, choose: renderChoose, connect: renderConnect, install: renderInstall,
		app: renderApp, loader: renderLoader, trial: renderTrial, done: renderDone,
	}[id]();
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
		" · DeltaMM's loader: ",
		h("a", { href: "#sim=loader" }, "radio with the loader"), ", ",
		h("a", { href: "#sim=cut" }, "cable pulled during the upload"), ", ",
		h("a", { href: "#sim=crash" }, "an update that crashes"),
		" · ", h("a", { href: "#sim=offline" }, "GitHub unreachable"),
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
		h("p", {}, "DeltaMM's own loader, if you install it, sits above the radio's boot loader and never touches it either: it writes only its two image slots and its record. Update mode stays the way back in every case; installing the factory firmware there simply replaces DeltaMM and its loader."),
		h("p", {}, "Calibration and radio information live in the radio's separate data flash. Installing firmware does not touch them; a backup protects them against anything else (a faulty tool, a repair, a mistake)."),
	);
}

/// What the practice radio is doing, and buttons to switch it off and on.
function simRadioControls({ update = false, normal = true, cycle = false } = {}) {
	if (!S.sim) return null;
	const r = S.sim.radio;
	const what = {
		normal: r.firmware === "factory" ? "switched on normally (factory firmware)" : `switched on normally, running DeltaMM ${r.runningVersion}${r.firmware === "loader" ? " with its loader" : ""}`,
		update: "in update mode",
		loader: "in DeltaMM's loader mode (blue LED blinking)",
		restarting: "restarting",
		off: "off",
	}[r.state];
	return h("div", { class: "actions" }, h("span", { class: "small" }, `Simulated radio: ${what}.`),
		update ? button("Simulate: switch on in update mode", () => { r.powerOn("update"); render(); }) : null,
		normal ? button("Simulate: switch on normally", () => { r.powerOn("normal"); render(); }) : null,
		cycle ? button("Simulate: switch the radio off and on", () => { r.powerOn("normal"); log("(practice) The radio was switched off and on"); radioWentAway(); }) : null,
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
	const plain = releasesFor("plain");
	const withLoader = releasesFor("loader-install");
	const forUsb = releasesFor("usb");
	const choice = (value, title, text, disabled = false) =>
		h("label", { class: "choice" },
			h("input", { type: "radio", name: "choice", value, checked: S.choice === value, disabled: disabled || S.busy, onchange: () => choose(value) }),
			h("strong", {}, title), h("span", { class: "small muted" }, text));
	// Install DeltaMM: with the loader when a release has it, else plain.
	const installChoice = withLoader.length ? "loader-release" : "release";
	const newest = withLoader[0] ?? plain[0];
	return [
		runningCard(),
		releasesNotice(),
		h("div", { class: "choices" },
			choice("usb", "Update DeltaMM",
				"The radio already runs DeltaMM (installed with this page): the new version goes in over USB while the radio is on. No keys to hold; you try it, then keep it or go back. About a minute." +
					(forUsb.length ? "" : ` ${releasesMissing("an image for the loader's slot")}`),
				false),
			choice(installChoice, "Install DeltaMM",
				newest
					? `From the factory firmware or an older DeltaMM: through update mode (power on holding PTT + PF3), once. Later updates are "Update DeltaMM". Newest: DeltaMM ${newest.version} from ${newest.repo}${newest.prerelease ? " (pre-release)" : ""}.`
					: `From the factory firmware or an older DeltaMM: through update mode (power on holding PTT + PF3), once. ${releasesMissing("a DeltaMM image")} You can still choose a DeltaMM image you have.`,
				false),
			choice("factory", "Install stock firmware", "Back to AnyTone's own firmware, from their release .zip or its .CDD file, through update mode."),
		),
		h("label", { class: "small advanced-toggle" },
			h("input", { type: "checkbox", id: "advanced-options", checked: S.advanced, disabled: S.busy, onchange: (e) => {
				S.advanced = e.target.checked;
				try { localStorage.setItem("flasher.advanced", S.advanced ? "1" : "0"); } catch {}
				if (!S.advanced && S.choice === "usb" && S.usbSource === "own") {
					S.usbSource = "release";
					choose("usb");
				} else if (!S.advanced && ["release", "own", "own-loader"].includes(S.choice) && S.choice !== installChoice) choose(null);
				else render();
			} }),
			" Show advanced options (your own builds, an install without the loader, an install without AnyTone's boot program)"),
		S.advanced
			? h("div", { class: "choices advanced" },
				installChoice !== "release" ? choice("release", "DeltaMM without the loader", plain.length ? `Through update mode, from a GitHub release's plain image. Every later update needs update mode too. Releases: ${plain.map((r) => r.version).join(", ")}.` : releasesMissing("a plain image"), !plain.length) : null,
				choice("own", "My own build", "A DeltaMM image (.bin) you built yourself, or one not listed on GitHub, through update mode. Not verified against a release: you vouch for it."),
				choice("own-loader", "My own build with the loader", "The three files of a DMM_LOADER build (dmm_stub.bin, deltamm_loader_slot.bin, dmm_loader.bin), through update mode. Not verified against a release."))
			: null,
		S.choice === "release" ? chooseRelease(plain, "plain") : null,
		S.choice === "loader-release" ? chooseRelease(withLoader, "loader-install") : null,
		S.choice === "usb" ? chooseUsb(forUsb) : null,
		S.choice === "own" ? chooseOwn() : null,
		S.choice === "own-loader" ? chooseOwnLoader() : null,
		S.choice === "factory" ? chooseFactory() : null,
		S.base?.slot.state === "empty" ? chooseBootProgram() : null,
		work(),
		S.plan ? planReport() : null,
	];
}

/// Why no release offers @p what: still loading, GitHub not reachable, or none has the file.
function releasesMissing(what) {
	if (S.releasesLoading) return "Looking for DeltaMM releases on GitHub…";
	if (!S.releases.length && S.releasesError) return "The release list on GitHub could not be loaded (see above).";
	return `No DeltaMM release listed from GitHub has ${what}.`;
}

/// The state of GitHub's release list, when it is not simply there.
function releasesNotice() {
	if (S.releasesLoading) return h("p", { class: "small muted" }, "Looking for DeltaMM releases on GitHub…");
	const notes = S.releasesNotes.length ? h("p", { class: "small muted" }, S.releasesNotes.join(" ")) : null;
	if (!S.releasesError) return notes;
	const none = !S.releases.length;
	return h("div", { class: `note ${none ? "warn" : "info"}` },
		h("p", {}, h("strong", {}, none ? "The DeltaMM releases on GitHub could not be listed. " : "Some DeltaMM releases on GitHub could not be listed. "), `${S.releasesError}.`),
		none ? h("p", {}, "You can still install a DeltaMM image you already have: choose it below; the page checks that its boot slot can take the boot program from AnyTone's file.") : null,
		notes,
		h("div", { class: "actions" }, button("Ask GitHub again", () => act(() => loadReleaseList({ force: true })))),
	);
}

const releaseKey = (r) => `${r.repo}@${r.tag}#${r.version}`;
const releasesFor = (mode) => availableReleases().filter((r) => suits(r, mode));
const releaseDate = (r) => (r.date ? r.date.slice(0, 10) : "");

/// A link that downloads @p kind of release @p r from GitHub (a new tab); in
/// practice mode a button that offers the synthetic file.
function downloadLink(r, kind) {
	const file = r.files[kind];
	if (S.sim) return h("button", { class: "small", onclick: () => download(file.name, S.sim.files[file.name]) }, `Download ${file.name}`);
	return h("a", { href: file.url, target: "_blank", rel: "noopener noreferrer", download: file.name }, file.name);
}

/// A GitHub release for @p mode ("plain", "loader-install" or "usb"): version,
/// notes, links to the file(s) on GitHub, and the picker that checks them.
function chooseRelease(releases, mode) {
	if (!releases.length) {
		const multiple = MODE_KINDS[mode].length > 1;
		return h("div", { class: "card release" },
			h("p", { class: "note info" }, releasesMissing(mode === "plain" ? "a plain image" : mode === "usb" ? "an image for the loader's slot" : "the loader's files")),
			filePicker(multiple ? "Choose the DeltaMM files you have (the image for the loader's slot, the stub and the loader):" : "Choose the DeltaMM image (.bin) you have:",
				".bin,.BIN", (files) => loadPicked(files, mode), { multiple }),
			pickedNote(mode),
		);
	}
	if (S.releaseIndex >= releases.length) S.releaseIndex = 0;
	const r = releases[S.releaseIndex];
	const kinds = MODE_KINDS[mode];
	const held = S.picked?.key === releaseKey(r) ? S.picked.parts : {};
	const select = h("select", { disabled: S.busy, onchange: () => { S.releaseIndex = Number(select.value); S.base = null; S.plan = null; S.picked = null; render(); } },
		releases.map((x, i) => h("option", { value: String(i), selected: i === S.releaseIndex }, `DeltaMM ${x.version} (${[x.repo, releaseDate(x), x.prerelease ? "pre-release" : ""].filter(Boolean).join(", ")})`)));
	return h("div", { class: "card release" },
		h("h3", {}, `DeltaMM ${r.version} `, r.prerelease ? h("span", { class: "badge" }, "pre-release") : null),
		releases.length > 1 ? h("div", { class: "actions" }, h("label", {}, "Version: ", select)) : null,
		h("p", { class: "small muted" }, `From ${r.repo}, release ${r.name || r.tag}${releaseDate(r) ? `, ${releaseDate(r)}` : ""}`,
			S.sim ? "" : [" · ", h("a", { href: r.url, target: "_blank", rel: "noopener noreferrer" }, "release page on GitHub")]),
		r.notes ? h("details", { class: "release-notes" }, h("summary", {}, "Release notes"), h("div", { class: "notes-text small" }, r.notes)) : null,
		h("ol", { class: "get-files" },
			h("li", {}, kinds.length > 1 ? "Download these three files from the release:" : "Download this file from the release:",
				h("ul", {}, kinds.map((k) => h("li", {}, downloadLink(r, k), ` (${size(r.files[k].size)}), the ${KIND_TEXT[k]}`, held[k] ? h("strong", {}, " ✓ chosen") : "")))),
			h("li", {}, filePicker(kinds.length > 1 ? "Then choose the downloaded files here (all three at once, or one after another):" : "Then choose the downloaded file here:",
				".bin,.BIN", (files) => loadPicked(files, mode), { multiple: kinds.length > 1 })),
		),
		S.sim ? h("div", { class: "actions" }, button(kinds.length > 1 ? "Use the practice files" : "Use the practice file", () => act(() => loadPicked(kinds.map((k) => simFile(r.files[k].name)), mode)))) : null,
		kinds.length > 1 && Object.keys(held).length && !S.base
			? h("p", { class: "note info" }, `Still needed: ${kinds.filter((k) => !held[k]).map((k) => r.files[k].name).join(", ")}.`)
			: null,
		h("p", { class: "small muted" }, "GitHub does not let other sites download release files, so your browser saves the file and you choose it here. Any DeltaMM image whose boot slot can take the boot program from AnyTone's file is accepted (another build too); one that matches a listed release is named as that release."),
		pickedNote(mode),
	);
}

/// What was picked, once it passed.
function pickedNote(mode) {
	if (!S.base?.verified) return null;
	const slot = S.base.slot?.state === "empty" ? "boot slot empty" : `boot slot ${S.base.slot?.state}, installed as it is (advanced)`;
	const extra = mode === "loader-install" ? ", with the stub and the loader" : "";
	return h("p", { class: S.base.slot?.state === "empty" ? "note ok" : "note warn" }, `✓ ${S.base.verified}: ${size(S.base.image.length)}, ${slot}${extra}.`);
}

function chooseUsb(releases) {
	const source = (value, title, disabled = false) =>
		h("label", {}, h("input", { type: "radio", name: "usb-source", value, checked: S.usbSource === value, disabled: disabled || S.busy, onchange: () => { S.usbSource = value; S.base = null; S.plan = null; render(); } }), " ", title);
	if (!S.advanced) S.usbSource = "release";
	else if (!releases.length && S.usbSource === "release") S.usbSource = "own";
	return h("div", {},
		h("p", { class: "small" }, "Needs DeltaMM with its loader on the radio (installed once through update mode). The next steps check that before anything is sent."),
		S.advanced ? h("div", { class: "actions" }, source("release", "A release from GitHub", !releases.length), source("own", "My own build (deltamm_loader_slot.bin, not verified)")) : null,
		S.usbSource === "release" ? chooseRelease(releases, "usb") : null,
		S.usbSource === "own"
			? h("div", {},
				filePicker("Your DeltaMM image for the loader's slot (deltamm_loader_slot.bin from a DMM_LOADER build):", ".bin,.BIN", (file) => loadOwnSlot(file)),
				S.base ? h("p", { class: "note ok" }, `✓ ${S.base.label}: ${size(S.base.image.length)}, an image for the loader's slot, ${S.base.slot.message}.`) : null,
				S.base?.slot.state === "missing" ? h("p", { class: "note warn" }, "This image has no boot slot; it is installed as it is. Whether receive audio and DMR work depends on how it was built.") : null)
			: null,
	);
}

/// "What does the radio run now?": DeltaMM's information request, then the programming protocol.
function runningCard() {
	const r = S.running;
	const advice = r && {
		"loader-app": ["ok", "Choose Update DeltaMM."],
		"loader-mode": ["ok", "Choose Update DeltaMM."],
		dmm: ["info", "This DeltaMM has no loader yet: choose Install DeltaMM once; after that, Update DeltaMM works without keys."],
		factory: ["info", "Choose Install DeltaMM."],
		unknown: ["warn", "Switch the radio on normally (display lit) and check again. If it runs DeltaMM, it has two ports with the same name: choose the other one."],
	}[r.kind];
	return h("div", { class: "card" },
		h("h3", {}, "What does the radio run now?"),
		h("p", { class: "small" }, "Optional. Switch the radio on normally, connect the cable and check: the page asks DeltaMM for its version and its loader; the factory firmware answers the programming protocol instead (it restarts after that)."),
		r ? h("p", { class: `note ${advice[0]}` }, h("strong", {}, r.text + ". "), advice[1]) : null,
		S.sim ? simRadioControls({ update: true }) : null,
		h("div", { class: "actions" }, button(r ? "Check again" : "Check the radio", () => act(doCheckRadio))),
	);
}

async function doCheckRadio() {
	S.running = null;
	const link = await openLink();
	try {
		let found = null;
		for (let i = 0; i < 2 && !found; i++) found = await probeDmm(link, { timeoutMs: 600 });
		if (found?.kind === "loader") {
			S.running = { kind: "loader-mode", text: `DeltaMM's loader is waiting (loader mode, ${found.info.a.version ? `DeltaMM ${found.info.a.version} in its run slot` : "no image in its run slot"})` };
		} else if (found?.kind === "app") {
			const l = found.info.loader;
			S.running = l.present
				? { kind: "loader-app", version: found.info.version, text: `DeltaMM ${found.info.version} with its loader: ${describeAppLoader(l)}` }
				: { kind: "dmm", version: found.info.version, text: `DeltaMM ${found.info.version}, without the loader` };
		} else {
			const cps = new CpsClient(link);
			try {
				await cps.enter();
				const id = await cps.identify();
				await cps.leave().catch(() => {});
				S.running = { kind: "factory", text: `${id.model === BACKUP_MODEL ? "AT-D878UVII" : id.model} with AnyTone's firmware ${id.version}` };
			} catch {
				S.running = { kind: "unknown", text: "No answer: not DeltaMM, and not in programming mode" };
			}
		}
		log(`The radio runs: ${S.running.text}`);
		if (!S.choice) {
			// Install DeltaMM: with the loader when a release has it, else the plain image.
			const install = releasesFor("loader-install").length ? "loader-release" : releasesFor("plain").length ? "release" : null;
			const pick = { "loader-app": "usb", "loader-mode": "usb", dmm: install, factory: install }[S.running.kind];
			if (pick) choose(pick);
		}
	} finally {
		await link.close();
	}
}

/// The DeltaMM releases listed from GitHub (in practice mode, the built-in synthetic ones).
function availableReleases() {
	return S.releases;
}

function choose(value) {
	S.choice = value;
	S.base = null;
	S.plan = null;
	S.noBoot = false;
	S.error = null;
	S.releaseIndex = 0;
	S.picked = null;
	render();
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

function chooseOwnLoader() {
	return h("div", {},
		filePicker("The three files from your DMM_LOADER build folder (boards/anytone_d878uv2): dmm_stub.bin, deltamm_loader_slot.bin and dmm_loader.bin. Choose all three at once:",
			".bin,.BIN", (files) => loadOwnLoaderSet(files), { multiple: true }),
		S.base ? h("p", { class: "note ok" }, `✓ ${S.base.label}: stub ${size(S.base.stub.length)}, app ${size(S.base.image.length)}, loader ${size(S.base.loader.length)}; ${S.base.slot.message}.`) : null,
		S.base?.slot.state === "missing" ? h("p", { class: "note warn" }, "The app has no boot slot; it is installed as it is.") : null,
	);
}

/// The AnyTone files the page recognises, with their names where known.
function factoryFileList() {
	return h("div", { class: "small muted" },
		h("p", {}, "Choose AnyTone's release .zip as downloaded, or the .CDD file taken out of it (the .spi and .CDI are not needed). Recognised by content, so a renamed file works too:"),
		h("ul", {}, FACTORY_FILES.map((f) =>
			h("li", {}, f.name, f.zip ? [": ", h("code", {}, f.zip), ", or from it ", h("code", {}, f.cdd)] : null))),
	);
}

function chooseFactory() {
	return h("div", {},
		filePicker("AnyTone's D878UVII firmware: the release .zip as downloaded, or the .CDD file (with its .spi and .CDI if you have them):",
			".zip,.CDD,.cdd,.spi,.SPI,.CDI,.cdi", (files) => loadFactoryPlan(files), { multiple: true }),
		factoryFileList(),
		S.sim ? h("div", { class: "actions" }, button("Use the simulated AnyTone .zip", () => act(() => loadFactoryPlan(simFactoryFile())))) : null,
		h("p", { class: "small muted" }, "Installing the factory firmware also removes DeltaMM's loader, if it is installed."),
	);
}

function chooseBootProgram() {
	const f = S.factory;
	return h("div", { class: "card" },
		h("h3", {}, "Add the baseband boot program"),
		h("p", {}, "The radio's baseband chip (SCT3258) carries both DMR and FM receive audio, and it needs a 2 KB boot program at every start. It belongs to AnyTone, so it is not on this site: the page takes it from AnyTone's firmware file on your computer and adds it to the image here in the browser. Nothing is uploaded."),
		factoryFileList(),
		f?.program
			? h("p", { class: "note ok" }, `✓ Boot program taken from ${f.entry.name} (${f.name}), SHA-256 checked.`)
			: [
				filePicker("Your AnyTone firmware file:", ".zip,.CDD,.cdd,.spi,.SPI,.CDI,.cdi", (files) => loadFactoryForSlot(files), { multiple: true }),
				S.sim ? h("div", { class: "actions" }, button("Use the simulated AnyTone .zip", () => act(() => loadFactoryForSlot(simFactoryFile())))) : null,
				!S.advanced ? null
				: S.noBoot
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
	const usb = p.kind === "usb";
	const updateMode = !usb && p.kind !== "factory";
	const stock = S.factory?.spi && S.factory?.cdi && !checkStockFiles({ image: S.factory.cdd, spi: S.factory.spi, cdi: S.factory.cdi }) ? S.factory : null;
	return h("div", { class: "note ok" },
		h("strong", {}, "Ready to install"),
		kv([
			["Firmware", p.label],
			["Size", usb
				? `${size(p.image.length)} (${p.image.length} bytes), sent to the loader's spare slot over USB`
				: `${size(p.image.length)} (${p.image.length} bytes), written to ${hexAddress(IMAGE_LOAD_ADDRESS)}`],
			p.kind === "loader-install" ? ["Contents", `the loader's stub, DeltaMM ${p.version} in the run slot (${size(p.appBytes)}), erased spare slot and record, the loader and its CRC-32`] : null,
			["SHA-256", h("code", {}, p.sha256)],
			["Baseband boot program", boot],
		]),
		p.kind === "factory"
			? null
			: h("div", { class: "actions" },
				button(`Download the ${usb ? "slot image" : "combined image"} (.bin)`, () => download(`${p.fileStem}.bin`, p.image)),
				stock && updateMode ? button("Download files for dmm-radio flash (.zip)", () => downloadUpdateFiles(p, stock)) : null,
			),
		p.kind === "factory" ? null : h("p", { class: "small muted" }, usb
			? "The .bin is the image this page sends, for `dmm-radio update` too. Keep it to yourself if it contains AnyTone's boot program."
			: stock
				? "The .bin is the image this page writes. The .zip has it as a .CDD with matching .spi and .CDI, for `dmm-radio flash`. Keep both to yourself: they contain AnyTone's boot program."
				: "The .bin is the image this page writes; `dmm-radio prepare` turns it into files for `dmm-radio flash`. Keep it to yourself if it contains AnyTone's boot program."),
		["loader-app", "loader-mode"].includes(S.running?.kind) && !usb && p.kind !== "loader-install"
			? h("p", { class: "note warn" }, "The radio has DeltaMM's loader. Installing this image through update mode replaces the loader's stub: the loader no longer starts, and updates over USB stop working until DeltaMM with the loader is installed again. For DeltaMM itself, Update DeltaMM over USB is the way that keeps it.")
			: null,
		h("div", { class: "actions" }, button("Continue", () => go(usb ? "app" : "connect"), "primary")),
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

/// The kind of DeltaMM file @p bytes is, from its contents: "plain" (an
/// image for update mode, with or without an info block), "slot", "stub",
/// "loader", "install", or "unknown".
function contentKind(bytes) {
	const kind = imageKind(bytes);
	if (kind === "none") return checkImage(bytes) ? "unknown" : "plain";
	return kind;
}

/// The version an image's info block names, if it has one.
function imageVersion(bytes) {
	return readImageInfo(bytes)?.version || null;
}

/// A file of the wrong kind for @p mode, found from its contents.
function contentKindText(name, kind, mode) {
	const need = MODE_KINDS[mode].map((k) => KIND_TEXT[k]).join(", ");
	if (kind === "unknown") return `${name} is not a DeltaMM image for the AT-D878UVII. This needs: ${need}.`;
	if (kind === "install") return `${name} is a complete first-install image; this needs: ${need}. Under Show advanced options, My own build installs it as it is.`;
	return `${name} is DeltaMM's ${KIND_TEXT[kind] ?? kind}; this needs: ${need}.`;
}

/// A verified file of another kind than @p mode needs.
function wrongKindText(name, hit, mode) {
	const v = hit.release.version;
	const is = `${name} (it matches ${hit.file.name}) is DeltaMM ${v}'s ${KIND_TEXT[hit.kind]}`;
	if (mode === "usb") {
		return `${is}, not the image for the loader's slot. Update DeltaMM needs ${hit.release.files.slot?.name ?? `DeltaMM_${v}_slot.bin`}.` +
			(hit.kind === "plain" ? " A plain image goes in through update mode: choose Install DeltaMM (or, under advanced options, DeltaMM without the loader)." : "");
	}
	if (mode === "plain") return `${is}, not the plain image. DeltaMM without the loader needs ${hit.release.files.plain?.name ?? `DeltaMM_${v}.bin`}; for the loader's files choose Install DeltaMM.`;
	return `${is}, not one of the loader's three files. Install DeltaMM with the loader needs DeltaMM_${v}_slot.bin, DeltaMM_${v}_stub.bin and DeltaMM_${v}_loader.bin` +
		(hit.kind === "plain" ? "; the plain image is for DeltaMM without the loader (under advanced options)." : ".");
}

/// The visitor picked file(s) downloaded from a GitHub release for @p mode
/// ("plain", "usb", "loader-install"): each must match a listed asset by
/// SHA-256, and be of a kind that mode needs; then the usual image checks. The
/// loader's three files may come in one pick or several.
async function loadPicked(files, mode) {
	files = [files].flat();
	S.base = null;
	S.plan = null;
	const kinds = MODE_KINDS[mode];
	const found = [];
	for (const file of files) {
		if (file.size > IMAGE_MAX_BYTES) throw new Error(`${file.name} is ${size(file.size)}, larger than any DeltaMM image. Choose the file downloaded from the release.`);
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (looksLikeZip(bytes)) throw new Error(`${file.name} is a zip file. Choose the DeltaMM image (.bin) itself.`);
		// A listed release only names the file; what decides is whether the
		// image's boot slot can be filled (below).
		const hits = matchSha256(availableReleases(), await sha256(bytes));
		const hit = hits.find((x) => kinds.includes(x.kind)) ?? hits[0];
		if (hit && !kinds.includes(hit.kind)) throw new Error(wrongKindText(file.name, hit, mode));
		const kind = hit?.kind ?? contentKind(bytes);
		if (!kinds.includes(kind)) throw new Error(contentKindText(file.name, kind, mode));
		log(hit ? `${file.name}: matches ${hit.file.name} of ${hit.release.repo} ${hit.release.tag}` : `${file.name}: a DeltaMM ${KIND_TEXT[kind] ?? kind}, not one of the listed releases`);
		found.push({ release: hit?.release ?? null, kind, name: file.name, bytes, version: hit?.release.version ?? imageVersion(bytes) });
	}
	const listed = found.filter((f) => f.release);
	const release = listed.length === found.length ? found[0].release : null;
	const key = release ? releaseKey(release) : `files:${found.map((f) => f.version).join(",")}`;
	if (listed.some((f) => releaseKey(f.release) !== releaseKey(listed[0].release))) {
		throw new Error(`The files come from different releases (${[...new Set(listed.map((f) => `DeltaMM ${f.release.version}`))].join(", ")}). Choose the files of one release.`);
	}
	if (release) {
		const index = releasesFor(mode).indexOf(release);
		if (index >= 0) S.releaseIndex = index;
	}
	const v = release?.version ?? found[found.length - 1].version ?? "build";
	const verified = release
		? `DeltaMM ${v} from ${release.repo}${release.prerelease ? " (pre-release)" : ""}, matches the release`
		: `DeltaMM ${v}, not one of the listed releases`;
	// The gate: an image is installed when its empty boot slot can be filled
	// from AnyTone's file. Anything else only with advanced options on.
	const slotGate = async (slot, name) => {
		if (slot.state === "empty") return;
		if (slot.state === "several" || slot.state === "invalid") throw new Error(`${name}: ${slot.message}. The page does not install an image with a broken boot slot.`);
		if (!S.advanced) {
			throw new Error(`${name} cannot take the boot program from AnyTone's file: ${slot.state === "filled" ? "its boot slot is already filled" : "it has no boot slot"}. ` +
				"The page installs such an image only with Show advanced options ticked.");
		}
		if (slot.state === "missing" &&
			!confirm(`${name} has no boot slot, so this page cannot tell which radio it is for. Install it only if you are sure it is DeltaMM built for the AT-D878UVII. Continue?`)) {
			throw new Error(`${name}: not installed (no boot slot to identify it).`);
		}
		log(`${name}: installed as it is (advanced: boot slot ${slot.state})`);
	};
	if (mode !== "loader-install") {
		const { bytes: image, name } = found[found.length - 1];
		const slot = findSlot(image);
		if (mode === "plain") {
			const kind = imageKind(image);
			if (["slot", "stub", "loader", "install"].includes(kind)) throw new Error(`${name} is DeltaMM's ${kind} image, not a plain image.`);
			const problem = checkImage(image);
			if (problem) throw new Error(`${name} fails the image check: ${problem}.`);
		} else {
			const problem = checkSlotImage(image);
			if (problem) throw new Error(`${name}: ${problem}.`);
		}
		await slotGate(slot, name);
		S.base = { image, slot, mode, verified, label: `DeltaMM ${v}`, fileStem: mode === "usb" ? `DeltaMM_${v}_slot` : `DeltaMM_${v}`, version: v };
		log(`${verified}: ${image.length} bytes, boot slot ${slot.state}${slot.offset != null ? ` at offset 0x${slot.offset.toString(16)}` : ""}`);
		await buildPlan();
		return;
	}
	if (S.picked && S.picked.key !== key && Object.keys(S.picked.parts).length) log(`Files picked earlier from another release are set aside: now DeltaMM ${v}`);
	const parts = S.picked?.key === key ? { ...S.picked.parts } : {};
	for (const f of found) parts[f.kind] = f;
	S.picked = { key, parts };
	const missing = kinds.filter((k) => !parts[k]);
	if (missing.length) {
		log(`DeltaMM ${v} with the loader: have ${kinds.filter((k) => parts[k]).join(", ")}; still needed ${missing.join(", ")}`);
		return;
	}
	const image = parts.slot.bytes;
	const bad = checkSlotImage(image) ?? checkStubImage(parts.stub.bytes) ?? checkLoaderImage(parts.loader.bytes);
	if (bad) throw new Error(`The loader files cannot be used: ${bad}.`);
	const slot = findSlot(image);
	await slotGate(slot, parts.slot.name);
	S.base = { image, slot, mode, verified: release ? `${verified} (all three files)` : verified, stub: parts.stub.bytes, loader: parts.loader.bytes, label: `DeltaMM ${v} with the loader`, fileStem: `DeltaMM_${v}_loader`, version: v };
	log(`${S.base.verified}: slot image ${image.length} bytes, stub ${parts.stub.bytes.length}, loader ${parts.loader.bytes.length}, boot slot ${slot.state}`);
	await buildPlan();
}

async function loadOwn(file) {
	S.base = null;
	S.plan = null;
	if (file.size > IMAGE_MAX_BYTES) throw new Error(`${file.name} is ${size(file.size)}, more than fits below the radio data (${size(IMAGE_MAX_BYTES)}).`);
	const image = new Uint8Array(await file.arrayBuffer());
	if (looksLikeZip(image)) throw new Error(`${file.name} is a zip file. Choose the firmware image (.bin) itself.`);
	const kind = imageKind(image);
	if (kind === "slot") throw new Error(`${file.name} is an image for DeltaMM's loader slot. Choose "Update DeltaMM over USB" for it, or "My own build with the loader" for the first install. Nothing is written.`);
	if (kind === "stub" || kind === "loader") throw new Error(`${file.name} is DeltaMM's ${kind}, not a firmware image. Choose "My own build with the loader" and pick all three files.`);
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
	const install = kind === "install";
	S.base = { image, slot, mode: "plain", label: install ? `${file.name} (DeltaMM with the loader, a first-install image)` : file.name, fileStem: file.name.replace(/\.[^.]*$/, "") };
	log(`${file.name}: ${image.length} bytes, ${slot.message}`);
	await buildPlan();
}

async function loadOwnSlot(file) {
	S.base = null;
	S.plan = null;
	if (file.size > SLOT_CAPACITY) throw new Error(`${file.name} is ${size(file.size)}, more than the loader's spare slot holds (${size(SLOT_CAPACITY)}).`);
	const image = new Uint8Array(await file.arrayBuffer());
	const kind = imageKind(image);
	if (kind === "plain" || kind === "none") throw new Error(`${file.name} is not an image for DeltaMM's loader slot (${kind === "plain" ? "it is a plain image for update mode" : "it has no image info block"}). Build with DMM_LOADER=ON and choose deltamm_loader_slot.bin, or install this one through update mode.`);
	const problem = checkSlotImage(image);
	if (problem) throw new Error(`${file.name}: ${problem}.`);
	const slot = findSlot(image);
	if (slot.state === "several" || slot.state === "invalid") throw new Error(`${file.name}: ${slot.message}. The page does not install an image with a broken boot slot.`);
	S.base = { image, slot, mode: "usb", label: `${file.name} (DeltaMM ${readImageInfo(image).version})`, fileStem: file.name.replace(/\.[^.]*$/, "") };
	log(`${file.name}: ${image.length} bytes, slot image, version ${readImageInfo(image).version}, ${slot.message}`);
	await buildPlan();
}

async function loadOwnLoaderSet(files) {
	S.base = null;
	S.plan = null;
	const parts = {};
	for (const file of files) {
		const bytes = new Uint8Array(await file.arrayBuffer());
		const kind = imageKind(bytes);
		if (!["slot", "stub", "loader"].includes(kind)) {
			throw new Error(`${file.name} is not one of the three files (${kind === "plain" ? "a plain image for update mode" : kind === "install" ? "a first-install image: choose it under My own build" : "no DeltaMM image info block"}).`);
		}
		if (parts[kind]) throw new Error(`Two ${kind} files: ${parts[kind].name} and ${file.name}.`);
		parts[kind] = { name: file.name, bytes };
	}
	const missing = ["stub", "slot", "loader"].filter((k) => !parts[k]);
	if (missing.length) throw new Error(`Missing: ${missing.map((k) => ({ stub: "dmm_stub.bin", slot: "deltamm_loader_slot.bin", loader: "dmm_loader.bin" })[k]).join(", ")}. Choose all three files at once.`);
	for (const [kind, check] of [["stub", checkStubImage], ["slot", checkSlotImage], ["loader", checkLoaderImage]]) {
		const problem = check(parts[kind].bytes);
		if (problem) throw new Error(`${parts[kind].name}: ${problem}.`);
	}
	const image = parts.slot.bytes;
	const slot = findSlot(image);
	if (slot.state === "several" || slot.state === "invalid") throw new Error(`${parts.slot.name}: ${slot.message}.`);
	const version = readImageInfo(image).version;
	S.base = { image, slot, mode: "loader-install", stub: parts.stub.bytes, loader: parts.loader.bytes, label: `DeltaMM ${version} with the loader (your build)`, fileStem: `DeltaMM_${version}_loader` };
	log(`Own loader build: stub ${parts.stub.bytes.length}, app ${image.length} (version ${version}), loader ${parts.loader.bytes.length} bytes; ${slot.message}`);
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

/// Works out the image to write from S.base, S.factory and S.noBoot. The boot
/// slot is filled the same way in every kind of image; for the first install
/// with the loader the filled app is then composed with the stub and the loader.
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
	const label = base.label + (boot === "none" ? " without the boot program (testing only)" : boot === "filled" ? " with the boot program" : "");
	const plan = { kind: S.choice, label, boot, fileStem: base.fileStem + suffix };
	if (base.mode === "usb") {
		const problem = checkSlotImage(image);
		if (problem) throw new Error(`The image fails the slot image check: ${problem}.`);
		Object.assign(plan, { kind: "usb", image, version: readImageInfo(image).version });
	} else if (base.mode === "loader-install") {
		const problem = checkSlotImage(image);
		if (problem) throw new Error(`The image fails the slot image check: ${problem}.`);
		const set = makeLoaderInstallImage(base.stub, image, base.loader);
		if (set.length !== INSTALL_IMAGE_BYTES) throw new Error("Internal error: the first-install image has the wrong size.");
		Object.assign(plan, { kind: "loader-install", image: set, appBytes: image.length, version: readImageInfo(image).version });
	} else {
		plan.image = image;
		plan.version = readImageInfo(image)?.version ?? null;
	}
	if (plan.kind !== "usb") {
		const problem = checkImage(plan.image);
		if (problem) throw new Error(`The image fails the image check: ${problem}.`);
	}
	plan.sha256 = await sha256(plan.image);
	S.plan = plan;
	log(`Plan: ${plan.label}, ${plan.image.length} bytes, SHA-256 ${plan.sha256}`);
}

/// A synthetic release asset as a picked file.
function simFile(name) {
	return new File([S.sim.files[name]], name);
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
		h("p", { class: "small muted" }, "PTT and PF1 is a different start-up (\"Initialize the radio?\" with the factory firmware, DeltaMM's loader mode with the loader): switch off and start again. The boot loader itself is never written, so a radio in update mode can always be flashed again."),
		simRadioControls({ update: true }),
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
				h("p", {}, "Keep the cable connected and do not switch the radio off while the install runs. ",
					p.kind === "loader-install" ? "It writes the whole area of DeltaMM and its loader (964 KB) and takes about a minute." : "It takes a minute or two."),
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
		S.installError = capital(e.message) + ".";
		log(`Install stopped: ${e.message}`);
		return;
	}
	log("Install finished; the radio starts the new firmware");
	await closeLink();
	S.step = "done";
}

// ---------------------------------------------------------------- update over USB: 4. DeltaMM

function renderApp() {
	const info = S.appInfo;
	const l = info?.loader;
	return [
		safetyNote(),
		h("p", {}, h("strong", {}, "Switch the radio on normally"), " (DeltaMM running, display lit), connect the USB cable, click Connect and choose the radio's port."),
		h("p", { class: "small muted" }, "DeltaMM shows two ports with the same name (28e9:018a): if the first does not answer, connect again and choose the other. Nothing is written in this step."),
		simRadioControls(),
		info && S.link
			? h("div", { class: `note ${l.present ? "ok" : "bad"}` },
				kv([["Running", `DeltaMM ${info.version}`], ["Loader", describeAppLoader(l)], ["New image", S.plan.label]]),
				!l.present
					? h("p", {}, "This DeltaMM runs without its loader, so it cannot take an image over USB. Install DeltaMM with the loader once through update mode (choose a release with the loader, or your own build with the loader); later updates then work from here.")
					: l.trial && l.previousKept
						? [
							h("p", {}, h("strong", {}, "The running image is still on trial. "), "Keep it or go back first: the previous image waits in the spare slot, and the new upload would need that slot."),
							h("div", { class: "actions" }, button("Keep it", () => act(doKeep), "primary"), button("Go back to the previous image", () => act(doGoBack))),
						]
						: h("p", {}, "Next, the radio restarts into its loader (the blue LED blinks; the display stays off) and waits for this page. Nothing is written until the whole image has arrived and checked out."))
			: null,
		work(),
		h("div", { class: "actions" },
			info && S.link && l.present && !(l.trial && l.previousKept) ? button("Restart into the loader", () => act(doRestartIntoLoader), "primary") : null,
			button(info && S.link ? "Connect again" : "Connect", () => act(doAppConnect), info && S.link ? "" : "primary"),
			l && !l.present ? button("Choose the install with the loader", () => { closeLink(); S.appInfo = null; choose(releasesFor("loader-install").length ? "loader-release" : "own-loader"); go("choose"); }) : null,
			button("Back", () => { closeLink(); go("choose"); }),
		),
	];
}

async function doAppConnect() {
	await closeLink();
	S.appInfo = null;
	const found = await selectDmmPort("app", { orLoader: true });
	if (found.kind === "loader") {
		// The radio waits in loader mode already (PTT + PF1, or an earlier restart): go on from there.
		log("The radio is in DeltaMM's loader mode already");
		S.usbError = null;
		S.usbResult = null;
		go("loader");
	}
	await accept(found.kind, found);
}

async function doRestartIntoLoader() {
	if (!S.link || !S.appInfo?.loader.present) throw new Error("Connect to DeltaMM first.");
	await new DeltaMmClient(S.link).enterLoader(false);
	log("DeltaMM restarts into its loader");
	await closeLink();
	S.loaderInfo = null;
	S.usbError = null;
	S.usbResult = null;
	go("loader");
	startWaiting("loader");
}

// ---------------------------------------------------------------- update over USB: 5. loader mode

function renderLoader() {
	const p = S.plan;
	const info = S.loaderInfo;
	if (!S.link || !info) {
		return [
			h("p", {}, "The radio restarts into DeltaMM's loader: the display stays off and the ", h("strong", {}, "blue LED blinks"), "."),
			h("div", { class: "note info" },
				h("p", {}, h("strong", {}, "Select the radio again. "),
					"In loader mode the radio is a different USB device (\"DeltaMM loader\", serial number DeltaMM-loader), so the browser asks for permission once more. Click the button and choose it from the list."),
				h("p", { class: "small" }, "If this browser was allowed to use the loader before, the page finds it by itself.")),
			S.usbError ? h("div", { class: "note bad" }, h("p", {}, h("strong", {}, "The upload stopped. "), S.usbError), h("p", {}, "Nothing was committed: the running image stays. Select the radio in loader mode again and upload again; the part that already arrived is checked and kept.")) : null,
			S.waiting ? h("p", { class: "small muted" }, `Looking for ${WANT_NAMES[S.waiting.want]} on the ports this page may already use…`) : null,
			simRadioControls({ normal: false }),
			work(),
			h("div", { class: "actions" },
				button("Select the radio in loader mode", () => act(doSelectLoader), "primary"),
				button("Back", () => go("app")),
			),
			h("p", { class: "small muted" }, "The loader restarts the radio by itself after 60 s without the PC. If the blue LED stopped blinking, go back and restart it into the loader again. With the radio off, holding PTT and PF1 while switching it on also starts the loader."),
		];
	}
	const blocked = trialBlocksUpload(info);
	const mode = (manual, title, text) =>
		h("label", { class: "choice" },
			h("input", { type: "radio", name: "usb-mode", checked: S.usbManual === manual, disabled: S.busy, onchange: () => { S.usbManual = manual; render(); } }),
			h("strong", {}, title), h("span", { class: "small muted" }, text));
	return [
		h("div", { class: "note ok" }, h("strong", {}, "Connected to DeltaMM's loader."), h("ul", { class: "small" }, describeLoaderInfo(info).map((line) => h("li", {}, line)))),
		blocked
			? h("div", { class: "note warn" },
				h("p", {}, h("strong", {}, "The image in the run slot is on trial, and the spare slot holds the only confirmed one. "), "Start the trial image and keep it, or bring the confirmed one back, before sending another."),
				h("div", { class: "actions" },
					button("Start the trial image", () => act(() => doLoaderRestart(RESTART_BOOT, { version: info.a.version })), "primary"),
					button("Bring the confirmed image back", () => act(() => doLoaderRestart(RESTART_ROLLBACK, { rollback: true })))))
			: [
				kv([["New image", p.label], ["Size", `${size(p.image.length)} of the spare slot's ${size(info.slotBSize)}`], ["Version", p.version]]),
				h("div", { class: "choices" },
					mode(true, "Try it first (recommended)",
						"The new image runs on trial and stays only when you click Keep it in the next step. Until then every start counts: after 3 starts without Keep it, the loader brings the current image back by itself."),
					mode(false, "Keep it by itself",
						"The new image confirms itself once it has run for 60 seconds. If it does not get that far 3 times in a row, the loader brings the current image back."),
				),
				S.usbError ? h("div", { class: "note bad" }, h("p", {}, h("strong", {}, "The upload stopped. "), S.usbError), h("p", {}, "Nothing was committed; the running image stays. Upload again: the part that already arrived is checked and kept.")) : null,
				h("p", {}, "Keep the cable connected. The upload takes about half a minute; then the radio swaps the new image in and restarts (about a minute). The radio's own boot loader and data are not touched."),
				work(),
				h("div", { class: "actions" },
					button(`Upload and start DeltaMM ${p.version}`, () => act(doUpload), "primary"),
					button("Restart without updating", () => act(() => doLoaderRestart(RESTART_BOOT, { version: info.a.version, cancelled: true })))),
			],
	];
}

async function doSelectLoader() {
	const found = await selectDmmPort("loader");
	await accept("loader", found);
}

async function doUpload(area) {
	const p = S.plan;
	if (!S.link || !S.loaderInfo) throw new Error("Select the radio in loader mode first.");
	if ((await sha256(p.image)) !== p.sha256) throw new Error("The image changed after it was checked. Choose it again.");
	const problem = checkSlotImage(p.image);
	if (problem) throw new Error(`The image fails the slot image check: ${problem}.`);
	const progress = progressView(`Sending DeltaMM ${p.version} to the spare slot`);
	S.abort = new AbortController();
	const stop = h("button", { onclick: () => S.abort?.abort() }, "Stop");
	area.replaceChildren(progress.el, h("div", { class: "actions" }, stop));
	S.usbError = null;
	const client = new LoaderClient(S.link);
	const manual = S.usbManual;
	let report;
	try {
		report = await client.upload(p.image, { manual, onProgress: progress.update, signal: S.abort.signal, log });
	} catch (e) {
		S.usbError = capital(e.message) + ".";
		log(`Upload stopped: ${e.message}`);
		if (S.link?.closed) {
			await closeLink();
			S.loaderInfo = null;
			startWaiting("loader");
		} else {
			S.loaderInfo = await client.info().catch(() => S.loaderInfo);
		}
		return;
	}
	log(`Uploaded: ${report.writtenChunks} chunks written${report.skippedChunks ? `, ${report.skippedChunks} already there` : ""}${report.retries ? `, ${report.retries} retries` : ""}; committed as ${manual ? "a trial (Keep it confirms)" : "keeping itself after 60 s"}`);
	S.usbResult = { report, version: p.version, manual };
	await doLoaderRestart(RESTART_BOOT, { version: p.version });
}

/// Restarts the loader (@p mode boot or roll back) and waits for DeltaMM.
async function doLoaderRestart(mode, expect) {
	await new LoaderClient(S.link).restart(mode);
	log(mode === RESTART_ROLLBACK ? "The loader brings the confirmed image back and restarts" : "The loader restarts the radio");
	await closeLink();
	S.loaderInfo = null;
	S.appInfo = null;
	S.usbExpect = expect;
	S.usbOutcome = null;
	go("trial");
	startWaiting("app");
}

// ---------------------------------------------------------------- update over USB: 6. keep it or go back

function renderTrial() {
	const e = S.usbExpect ?? {};
	const info = S.appInfo;
	if (!S.link || !info) {
		return [
			h("p", {}, e.rollback
				? "The loader brings the previous image back and restarts the radio (about a minute; the red LED is on while it writes)."
				: e.cancelled ? "The radio restarts the image it has." : "The loader swaps the new image in and restarts the radio (about a minute; the red LED is on while it writes). Then DeltaMM starts."),
			h("div", { class: "note info" },
				h("p", {}, h("strong", {}, "Then select the radio again. "),
					"Running DeltaMM, the radio is again a different USB device from the loader, so click the button and choose DeltaMM's port once the display is lit."),
				h("p", { class: "small" }, "If this browser was allowed to use DeltaMM's port before, the page finds it by itself.")),
			S.waiting ? h("p", { class: "small muted" }, `Looking for ${WANT_NAMES[S.waiting.want]} on the ports this page may already use…`) : null,
			simRadioControls({ normal: false }),
			work(),
			h("div", { class: "actions" }, button("Select the radio (DeltaMM)", () => act(doSelectApp), "primary")),
		];
	}
	const l = info.loader;
	const expected = e.version && !e.rollback;
	const arrived = !expected || info.version === e.version;
	const fallback = expected && !arrived;
	const notes = [];
	if (fallback) {
		notes.push(h("p", { class: "note warn" }, h("strong", {}, `The radio runs DeltaMM ${info.version}, not ${e.version}. `),
			l.fallback ? `The loader brought the previous image back: ${fallbackName(l.fallback)}.` : "The new image did not stay."));
	} else if (e.cancelled) {
		notes.push(h("p", { class: "note ok" }, h("strong", {}, `DeltaMM ${info.version} runs, unchanged.`)));
	} else if (e.rollback) {
		notes.push(h("p", { class: "note ok" }, h("strong", {}, `Back to DeltaMM ${info.version}. `), l.previousKept ? "The other image is still in the spare slot: Go back again swaps them once more." : ""));
	} else {
		notes.push(h("p", { class: "note ok" }, h("strong", {}, `DeltaMM ${info.version} runs.`)));
	}
	const trialText = l.manual
		? h("div", { class: "note info" },
			h("p", {}, h("strong", {}, `On trial: start ${l.attempts} of ${l.maxAttempts}. `), "Check that the radio works for you: receive (FM and DMR), transmit, your channels. Then:"),
			h("ul", {},
				h("li", {}, h("strong", {}, "Keep it"), " confirms the new image; the previous one stays in the spare slot until the next update, so you can still go back later."),
				h("li", {}, h("strong", {}, "Go back"), " brings the previous image back now."),
				h("li", {}, "If you do neither, the trial ends by itself: every start of the radio counts, and after ", String(l.maxAttempts), " starts without Keep it the loader brings the previous image back by itself. So a new image that does not start properly cannot leave the radio unusable.")))
		: h("div", { class: "note info" },
			h("p", {}, h("strong", {}, `On trial: start ${l.attempts} of ${l.maxAttempts}. `), `It keeps itself once it has run for 60 seconds${S.sim ? ` (${Math.round(S.sim.radio.confirmAfterMs / 1000)} s in practice mode)` : ""}; Keep it does that now. If it does not run that long ${l.maxAttempts} times, the loader brings the previous image back.`));
	return [
		...notes,
		kv([["Running", `DeltaMM ${info.version}`], ["Loader", describeAppLoader(l)]]),
		l.trial ? trialText : null,
		simRadioControls({ normal: false, cycle: l.trial }),
		work(),
		h("div", { class: "actions" },
			l.trial ? button("Keep it", () => act(doKeep), "primary") : null,
			l.previousKept ? button(l.trial ? "Go back" : "Go back to the previous image", () => act(doGoBack)) : null,
			button("Check again", () => act(doRefreshApp)),
			button(l.trial ? "Finish without deciding" : "Finish", () => {
				S.usbOutcome = fallback ? "fallback" : e.rollback ? "back" : l.trial ? "trial" : e.cancelled ? "unchanged" : "kept";
				closeLink();
				go("done");
			}, l.trial ? "" : "primary"),
		),
	];
}

async function doSelectApp() {
	const found = await selectDmmPort("app");
	await accept("app", found);
}

async function doRefreshApp() {
	if (!S.link || S.link.closed) {
		await closeLink();
		S.appInfo = null;
		startWaiting("app");
		return;
	}
	S.appInfo = await new DeltaMmClient(S.link).info();
	log(`DeltaMM ${S.appInfo.version}: ${describeAppLoader(S.appInfo.loader)}`);
}

async function doKeep() {
	const client = new DeltaMmClient(S.link);
	await client.confirm();
	S.appInfo = await client.info();
	log(`Kept DeltaMM ${S.appInfo.version}: ${describeAppLoader(S.appInfo.loader)}`);
	if (S.step === "trial") {
		S.usbOutcome = "kept";
		await closeLink();
		go("done");
	}
}

async function doGoBack() {
	const info = await new DeltaMmClient(S.link).info();
	if (!info.loader.previousKept) throw new Error("The radio keeps no previous image to go back to.");
	await new DeltaMmClient(S.link).enterLoader(true);
	log("DeltaMM restarts into the loader to bring the previous image back");
	await closeLink();
	S.appInfo = null;
	S.usbExpect = { rollback: true };
	go("trial");
	startWaiting("app");
}

// ---------------------------------------------------------------- done

function renderDone() {
	const p = S.plan;
	if (p.kind === "usb") return renderUsbDone();
	const factory = p.kind === "factory";
	return [
		h("p", { class: "note ok" }, h("strong", {}, "Done. "), `${p.label} is installed. The radio restarts by itself with the new firmware.`),
		p.kind === "loader-install"
			? h("p", { class: "note info" }, "At its first start DeltaMM's loader checks the installed image and adopts it as confirmed. From now on, choose ", h("strong", {}, "Update DeltaMM over USB (no keys)"), " for new versions: no key combination, and the previous image is kept to go back to.")
			: null,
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
		h("div", { class: "actions" }, button("Start over", startOver)),
	];
}

function renderUsbDone() {
	const info = S.appInfo;
	const text = {
		kept: `DeltaMM ${info?.version ?? S.plan.version} is installed and kept. The previous image stays in the spare slot until the next update.`,
		trial: `DeltaMM ${info?.version ?? S.plan.version} runs on trial. Keep it later from this page (Update over USB, then Keep it), or let it go: after 3 starts without Keep it the loader brings the previous image back by itself.`,
		back: `The radio runs DeltaMM ${info?.version ?? ""} again, the image from before.`,
		fallback: `The new image did not stay; the radio runs DeltaMM ${info?.version ?? ""}, the image from before.`,
		unchanged: `Nothing was updated; the radio runs DeltaMM ${info?.version ?? ""} as before.`,
	}[S.usbOutcome] ?? "Done.";
	return [
		h("p", { class: `note ${S.usbOutcome === "fallback" ? "warn" : "ok"}` }, h("strong", {}, "Done. "), text),
		h("ul", {},
			h("li", {}, "FM and DMR receive: listen to channels you know."),
			h("li", {}, "Your channels and settings: open the ", h("a", { href: "../codeplug/" }, "codeplug editor"), "."),
		),
		h("p", {}, "Update mode (PTT + PF3 at power-on) stays the way back to any firmware, the factory one included."),
		h("div", { class: "actions" }, button("Start over", startOver)),
	];
}

/// Back to the choice; in practice mode the simulated radio keeps what it has.
function startOver() {
	if (!S.sim) {
		location.reload();
		return;
	}
	closeLink();
	Object.assign(S, { choice: null, base: null, plan: null, noBoot: false, installError: null, appInfo: null, loaderInfo: null, usbError: null, usbResult: null, usbExpect: null, usbOutcome: null, running: null });
	go("choose");
}

// ---------------------------------------------------------------- start

/// Lists the DeltaMM releases of the repositories in data/sources.json from
/// GitHub (cached in this tab for 10 minutes); in practice mode the built-in
/// synthetic list, without any network.
async function loadReleaseList({ force = false } = {}) {
	S.releasesLoading = true;
	S.releasesNotes = [];
	if (!S.busy) render();
	try {
		let sources;
		let options;
		if (S.sim) {
			sources = S.sim.sources;
			options = { fetch: S.sim.fetch, storage: null };
		} else {
			const response = await fetch(new URL("../data/sources.json", location.href), { cache: "no-cache" });
			if (!response.ok) throw new Error(`data/sources.json: HTTP ${response.status}`);
			sources = parseSources(await response.json());
			let storage = null;
			try {
				storage = globalThis.sessionStorage ?? null;
			} catch {
				// Storage not allowed: ask GitHub every time.
			}
			options = { fetch: (...args) => fetch(...args), storage };
		}
		const result = await loadReleases(sources, { ...options, force });
		S.releases = result.releases;
		S.releasesError = result.errors.length ? result.errors.map((e) => `${e.repo}: ${e.message}`).join("; ") : null;
		S.releasesNotes = result.notes.map((n) => `${n.repo}: ${n.message}.`);
		log(`Releases from GitHub: ${S.releases.length ? S.releases.map((r) => `${r.version} (${r.repo}${r.prerelease ? ", pre-release" : ""})`).join(", ") : "none"}`);
		if (S.releasesError) log(`Release list: ${S.releasesError}`);
	} catch (e) {
		S.releases = [];
		S.releasesError = `the list of sources could not be loaded (${e.message})`;
		log(`Release list: ${S.releasesError}`);
	} finally {
		S.releasesLoading = false;
	}
	if (S.releaseIndex >= availableReleases().length) S.releaseIndex = 0;
}

/// A GitHub release as the API lists it, for the practice mode's built-in list.
async function simApiRelease(repo, { tag, name, body, prerelease, date, files }) {
	return {
		tag_name: tag, name, body, prerelease, draft: false, published_at: date,
		html_url: `https://github.com/${repo}/releases/tag/${tag}`,
		assets: await Promise.all(Object.entries(files).map(async ([file, bytes]) => ({
			name: file, size: bytes.length, digest: `sha256:${await sha256(bytes)}`, browser_download_url: `https://github.com/${repo}/releases/download/${tag}/${file}`,
		}))),
	};
}

async function startSim(fault) {
	const crash = fault === "crash";
	const version = crash ? "0.0.1-practice-crash" : "0.0.1-practice";
	const older = "0.0.0-practice-old";
	const newest = {
		[`DeltaMM_${version}.bin`]: makeSimImage(),
		[`DeltaMM_${version}_slot.bin`]: makeSimSlotImage({ version }),
		[`DeltaMM_${version}_stub.bin`]: makeSimStub({ version }),
		[`DeltaMM_${version}_loader.bin`]: makeSimLoaderImage({ version }),
		"SHA256SUMS": new TextEncoder().encode("(practice)\n"),
	};
	const old = { [`DeltaMM_${older}.bin`]: makeSimImage({ seed: 5 }) };
	const repo = "practice/firmware";
	const api = [
		await simApiRelease(repo, {
			tag: `v${version}`, name: `DeltaMM ${version} (practice)`, prerelease: true, date: "2026-01-02T10:00:00Z", files: newest,
			body: "## Practice release\n\nSynthetic images for the **practice mode**: they would not run on a radio." + (crash ? " The image for the loader crashes at every start." : "") +
				"\n\n- `DeltaMM_" + version + ".bin`: plain image\n- `_slot.bin`, `_stub.bin`, `_loader.bin`: with DeltaMM's loader",
		}),
		await simApiRelease(repo, { tag: `v${older}`, name: `DeltaMM ${older} (practice)`, prerelease: false, date: "2025-12-01T10:00:00Z", files: old, body: "An older practice release, a plain image only." }),
	];
	const factory = await makeSimFactory();
	const withLoader = ["loader", "cut", "crash"].includes(fault);
	const options = { yieldEvery: 16, restartMs: 1200, confirmAfterMs: 20000 };
	if (fault === "cut") options.cutAfterWrites = 20;
	// A radio with the loader runs an older practice image, its boot slot filled from the simulated AnyTone file.
	const radio = withLoader ? SimRadio.withLoader(fillSlot(makeSimSlotImage({ version: "0.0.0-practice", seed: 3 }), factory.program), options) : new SimRadio(options);
	if (fault === "nak") radio.refuseFrame = 2000;
	if (fault === "silent") radio.silentFrame = 2000;
	if (fault === "model") radio.bootModel = "D878UV";
	radio.onEvent = (text) => {
		log(`(practice radio) ${text}`);
		if (!S.busy) setTimeout(render);
	};
	S.sim = {
		radio,
		factory,
		files: { ...newest, ...old }, // the synthetic release assets by name
		permitted: new Set(), // the kinds of port the "browser" was allowed to use
		sources: [{ repo, prereleases: true }],
		// GitHub's API, played without the network: the built-in list, or (#sim=offline) unreachable.
		fetch: async (url) => {
			if (fault === "offline") throw new TypeError("Failed to fetch (practice: offline)");
			if (!String(url).startsWith(`https://api.github.com/repos/${repo}/releases`)) throw new Error(`practice mode: no network (${url})`);
			return new Response(JSON.stringify(api), { status: 200, headers: { "content-type": "application/json" } });
		},
	};
	parseReleases(api, repo); // the built-in list parses (fails loudly otherwise)
	log(`Practice mode${fault ? ` (${fault})` : ""}: simulated radio, switched on normally${withLoader ? ", running DeltaMM 0.0.0-practice with its loader" : ""}`);
	globalThis.flasherPractice = S; // for poking at the practice mode from the browser console
}

window.addEventListener("hashchange", () => location.reload());
if (!simMatchHash() && serialSupported()) {
	navigator.serial.addEventListener("disconnect", (event) => {
		if (S.link && S.link.port === event.target) radioWentAway();
	});
}
window.addEventListener("beforeunload", (event) => {
	if (S.busy) event.preventDefault();
});

function simMatchHash() {
	return /^#sim(?:=(\w+))?$/.exec(location.hash);
}
const simMatch = simMatchHash();
if (simMatch) await startSim(simMatch[1] ?? "");
render();
await loadReleaseList();
if (!S.busy) render();
