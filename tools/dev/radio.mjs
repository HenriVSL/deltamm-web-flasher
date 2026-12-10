#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// Runs the flasher's and codeplug editor's own modules against a real radio
// from a terminal (Linux), for hardware tests of the code the pages run.
//
//   radio.mjs ports
//   radio.mjs identify                      programming protocol: model, version
//   radio.mjs backup <out.zip> [--quick]    the flasher's backup
//   radio.mjs read <out.d878img>            the editor's codeplug read
//   radio.mjs edit-test                     rename channel 1, write, read back, restore
//   radio.mjs prefs                         DeltaMM's settings record, decoded
//   radio.mjs set-offset <Hz|default>       set DeltaMM's frequency offset through the editor's
//                                           read, encode and write, then read it back
//   radio.mjs flash --release <DeltaMM_<v>.bin> --factory <AnyTone .zip|.CDD>
//   radio.mjs flash --factory-only <AnyTone .zip|.CDD>
//   radio.mjs flash --bin <image.bin> [--factory <file>]
//   radio.mjs flash --release <DeltaMM_<v>.bin> --with-loader --factory <file>   first install with DeltaMM's loader
// With DeltaMM's loader installed (no keys; loader.js):
//   radio.mjs update <slot image|--release <DeltaMM_<v>.bin>> [--factory <AnyTone .zip|.CDD>] [--keep] [--no-boot]
//                                           fill the boot slot, restart into the loader, upload,
//                                           commit as a trial (default: only confirm keeps it)
//                                           or --keep (it confirms itself after 60 s), wait for it
//   radio.mjs confirm                       keep the image on trial
//   radio.mjs rollback                      bring the previous image back
//   radio.mjs loader-info [--enter]         what DeltaMM or its loader reports; --enter restarts into the loader
//
// Options: --port <device> (default: the first 28e9:018a data port; for the
// loader commands the port is found by USB serial number, "DeltaMM" for the
// app and "DeltaMM-loader" for the loader, so leave --port out across restarts),
// --wait <s> (flash: wait for a radio in update mode; update/rollback: for the
// new image, default 240).
// --release names a file downloaded from a GitHub release (any of the
// release's DeltaMM files); the others it needs (_slot.bin, _stub.bin,
// _loader.bin) are taken from the same folder, and each must match a file of
// the releases listed from GitHub (data/sources.json, github.js) by SHA-256.
// --bin and a plain slot image path are not verified.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NodeSerialLink } from "./node-serial.mjs";
import { sha256, sleep, equal } from "../../static/js/bytes.js";
import { CpsClient, readBackup, readBackupOfKind, makeBackupFile, backupFileName, backupFileNameOfKind, D878UV2_PARTS } from "../../static/js/flasher/backup.js";
import { checkImage, extractBootProgram, fillSlot, findFactoryCdd, findSlot, identifyFactory, IMAGE_LOAD_ADDRESS } from "../../static/js/flasher/combiner.js";
import { UpdateClient, probeUpdateMode } from "../../static/js/flasher/update.js";
import {
	DeltaMmClient, LoaderClient, probeDmm, describeAppLoader, describeLoaderInfo, trialBlocksUpload, APP_SERIAL, LOADER_SERIAL, RESTART_BOOT, RESTART_ROLLBACK,
} from "../../static/js/flasher/loader.js";
import { checkSlotImage, makeLoaderInstallImage, readImageInfo, checkStubImage, checkLoaderImage } from "../../static/js/flasher/loader_images.js";
import { fileName, loadReleases, matchSha256, parseAssetName, parseSources } from "../../static/js/flasher/github.js";
import { ProgrammingSession } from "../../static/js/codeplug/protocol.js";
import { readCodeplug, writePlan, writeCodeplug } from "../../static/js/codeplug/plan.js";
import { CodeplugImage } from "../../static/js/codeplug/image.js";
import { changes, decode, encode } from "../../static/js/codeplug/model.js";
import * as L from "../../static/js/codeplug/layout.js";
import { FIELDS as DMM_FIELDS, offsetText, roundOffset, valueText } from "../../static/js/codeplug/dmm_prefs.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const opt = (name) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
};
const flag = (name) => args.includes(name);
const log = (...a) => console.log(...a);

/// Data ports of 28e9:018a radios: DeltaMM's interface 0, or the only one.
function radioPorts() {
	const out = [];
	for (const name of fs.readdirSync("/sys/class/tty").filter((n) => n.startsWith("ttyACM"))) {
		const dev = fs.realpathSync(`/sys/class/tty/${name}/device`);
		const usb = path.dirname(dev);
		const read = (f) => {
			try {
				return fs.readFileSync(path.join(usb, f), "utf8").trim();
			} catch {
				return "";
			}
		};
		if (read("idVendor") !== "28e9" || read("idProduct") !== "018a") continue;
		const iface = fs.readFileSync(path.join(dev, "bInterfaceNumber"), "utf8").trim();
		out.push({ device: `/dev/${name}`, iface, serial: read("serial"), product: read("product") });
	}
	return out.sort((a, b) => a.device.localeCompare(b.device));
}

function dataPort() {
	if (opt("--port")) return opt("--port");
	const ports = radioPorts().filter((p) => p.iface === "00");
	if (!ports.length) throw new Error("no radio found (28e9:018a)");
	return ports[0].device;
}

async function withCps(fn) {
	const link = NodeSerialLink.open(dataPort());
	try {
		const client = new CpsClient(link);
		await client.enter();
		const id = await client.identify();
		log(`radio: ${id.model} ${id.version}`);
		try {
			return await fn(client, id, link);
		} finally {
			await client.leave().catch(() => {});
		}
	} finally {
		await link.close();
	}
}

async function withSession(fn) {
	const link = NodeSerialLink.open(dataPort());
	const session = new ProgrammingSession(link, { log: (t) => log("  " + t) });
	try {
		await session.enter();
		const id = await session.identify();
		log(`radio: ${id.model} ${id.version}`);
		return await fn(session, id);
	} finally {
		await session.end().catch(() => {});
		await link.close();
	}
}

const progress = (label) => {
	let last = -1, lastPhase;
	return (done, total, phase) => {
		const pct = Math.floor((100 * done) / total);
		if (phase !== lastPhase) [last, lastPhase] = [-1, phase];
		if (pct !== last && pct % 10 === 0) {
			last = pct;
			log(`  ${label}${phase ? ` (${phase})` : ""} ${pct} %`);
		}
	};
};

async function openFile(p) {
	return fs.openAsBlob(p);
}

let releaseList = null;

/// The DeltaMM file of @p kind ("plain", "slot", "stub", "loader") next to
/// the downloaded release file @p spec, verified against GitHub's list.
async function releaseFile(spec, kind) {
	const named = parseAssetName(path.basename(spec));
	if (!named) throw new Error(`--release wants a file downloaded from a GitHub release, named DeltaMM_<version>[_slot|_stub|_loader].bin, not ${spec}`);
	const file = path.join(path.dirname(spec), fileName(named.version, kind));
	if (!fs.existsSync(file)) throw new Error(`no ${file}: download it from the release`);
	const bytes = new Uint8Array(fs.readFileSync(file));
	if (!releaseList) {
		const sources = parseSources(JSON.parse(fs.readFileSync(path.join(ROOT, "data/sources.json"), "utf8")));
		releaseList = await loadReleases(sources, { storage: null });
	}
	const hit = matchSha256(releaseList.releases, await sha256(bytes)).find((h) => h.kind === kind);
	if (!hit) {
		const why = releaseList.errors.map((e) => `${e.repo}: ${e.message}`).join("; ");
		throw new Error(`${file} does not match a ${kind} file of the releases on GitHub${why ? ` (${why})` : ""}; --bin takes an unverified image`);
	}
	log(`${path.basename(file)}: ${hit.release.repo} ${hit.release.tag}, SHA-256 verified`);
	return { bytes, version: hit.release.version };
}

async function flash() {
	let image;
	let label;
	let loaderParts = null;
	if (opt("--release") && flag("--with-loader")) {
		const slot = await releaseFile(opt("--release"), "slot");
		loaderParts = { stub: (await releaseFile(opt("--release"), "stub")).bytes, loader: (await releaseFile(opt("--release"), "loader")).bytes };
		image = slot.bytes;
		label = `DeltaMM ${slot.version} with the loader`;
		for (const problem of [checkSlotImage(image), checkStubImage(loaderParts.stub), checkLoaderImage(loaderParts.loader)]) if (problem) throw new Error(problem);
	} else if (opt("--release")) {
		const plain = await releaseFile(opt("--release"), "plain");
		image = plain.bytes;
		label = `DeltaMM ${plain.version}`;
	} else if (opt("--bin")) {
		image = new Uint8Array(fs.readFileSync(opt("--bin")));
		label = path.basename(opt("--bin"));
	}
	if (opt("--factory-only")) {
		const found = await findFactoryCdd(await openFile(opt("--factory-only")));
		if (!(await identifyFactory(found.cdd))) throw new Error("not a known factory firmware file");
		image = found.cdd;
		label = found.name;
	} else if (opt("--factory")) {
		const found = await findFactoryCdd(await openFile(opt("--factory")));
		const { program, factory } = await extractBootProgram(found.cdd);
		log(`boot program from ${factory.name} (${found.name})`);
		const slot = findSlot(image);
		if (slot.state !== "empty") throw new Error(`slot: ${slot.message}`);
		image = fillSlot(image, program);
	}
	if (loaderParts) {
		image = makeLoaderInstallImage(loaderParts.stub, image, loaderParts.loader);
		log(`first-install image: stub ${loaderParts.stub.length}, app, loader ${loaderParts.loader.length} bytes`);
	}
	if (!image) throw new Error("nothing to flash");
	const problem = checkImage(image);
	if (problem) throw new Error(problem);
	log(`image: ${label}, ${image.length} bytes, SHA-256 ${await sha256(image)}`);

	// Wait for a radio that answers in update mode.
	const deadline = Date.now() + Number(opt("--wait") ?? 0) * 1000;
	let link;
	let shown = false;
	let silent = null; // a radio that did not answer: wait for it to go away
	for (;;) {
		const ports = radioPorts();
		if (silent && !ports.some((p) => p.device === silent)) silent = null;
		if (ports.length === 1 && !silent) {
			try {
				link = NodeSerialLink.open(ports[0].device);
				if (await probeUpdateMode(link, { attempts: 2 })) break;
				await link.close();
				link = null;
				silent = ports[0].device;
				log("the radio is switched on normally: switch it off and on again in update mode");
			} catch {
				link = null;
			}
		}
		if (Date.now() > deadline) throw new Error("no radio in update mode");
		if (!shown) {
			log("waiting for a radio in update mode…");
			shown = true;
		}
		await sleep(1000);
	}
	const client = new UpdateClient(link);
	const id = await client.identify();
	log(`boot loader: model ${id.model}, version ${id.version}`);
	const started = Date.now();
	await client.write(IMAGE_LOAD_ADDRESS, image, { onProgress: progress("flash") });
	await client.finish();
	log(`flashed in ${((Date.now() - started) / 1000).toFixed(1)} s; the radio restarts`);
	await link.close();
}


// ---------------------------------------------------------------- DeltaMM's loader

/// Opens the first port that answers as @p want ("app" or "loader"), waiting
/// up to @p seconds: --port, or the radio's ports with the USB serial number
/// of the app ("DeltaMM") or the loader ("DeltaMM-loader").
async function waitForDmm(want, seconds = 0) {
	const deadline = Date.now() + seconds * 1000;
	for (;;) {
		const devices = opt("--port") ? [opt("--port")] : radioPorts().filter((p) => p.serial === (want === "loader" ? LOADER_SERIAL : APP_SERIAL)).map((p) => p.device);
		for (const device of devices) {
			let link;
			try {
				link = NodeSerialLink.open(device);
			} catch {
				continue;
			}
			const found = await probeDmm(link);
			if (found?.kind === want) return { link, info: found.info, device };
			if (!found && !opt("--port")) await link.write(new TextEncoder().encode("\n")).catch(() => {}); // the log port's console
			await link.close();
		}
		if (Date.now() >= deadline) return null;
		await sleep(300);
	}
}

/// Gets the radio into loader mode: it is there, or DeltaMM is asked to restart into it.
async function reachLoader() {
	const there = await waitForDmm("loader");
	if (there) return there;
	const app = await waitForDmm("app");
	if (!app) throw new Error("no radio running DeltaMM or its loader found");
	await new DeltaMmClient(app.link).enterLoader(false);
	await app.link.close();
	log("restarting into the loader");
	const loader = await waitForDmm("loader", 30);
	if (!loader) throw new Error("the loader did not answer within 30 s");
	return loader;
}

/// Waits for DeltaMM after a restart and prints what it runs.
async function waitForApp(seconds) {
	const app = await waitForDmm("app", seconds);
	if (!app) throw new Error(`no DeltaMM answered within ${seconds} s; radio.mjs loader-info shows what the radio does now`);
	log(`running:  DeltaMM ${app.info.version} on ${app.device}`);
	log(`loader:   ${describeAppLoader(app.info.loader)}`);
	await app.link.close();
	return app.info;
}

async function update() {
	const waitSeconds = Number(opt("--wait") ?? 240);
	let image;
	let label;
	if (opt("--release")) {
		const slot = await releaseFile(opt("--release"), "slot");
		image = slot.bytes;
		label = `DeltaMM ${slot.version}`;
	} else if (args[1] && !args[1].startsWith("--")) {
		image = new Uint8Array(fs.readFileSync(args[1]));
		label = path.basename(args[1]);
	} else {
		throw new Error("usage: radio.mjs update <slot image|--release <DeltaMM_<v>_slot.bin>> [--factory <file>] [--keep] [--no-boot]");
	}
	const problem = checkSlotImage(image);
	if (problem) throw new Error(problem);
	const slot = findSlot(image);
	if (slot.state === "empty") {
		if (opt("--factory")) {
			const found = await findFactoryCdd(await openFile(opt("--factory")));
			const { program, factory } = await extractBootProgram(found.cdd);
			log(`boot program from ${factory.name} (${found.name})`);
			image = fillSlot(image, program);
		} else if (!flag("--no-boot")) {
			throw new Error("the boot slot is empty: give --factory <AnyTone .zip|.CDD>, or --no-boot to test without receive audio");
		}
	} else if (slot.state !== "filled" && slot.state !== "missing") {
		throw new Error(`boot slot: ${slot.message}`);
	}
	const manual = !flag("--keep");
	const version = readImageInfo(image).version;
	log(`image:    ${label}, ${image.length} bytes, version ${version}, SHA-256 ${await sha256(image)}, ${manual ? "trial: only confirm keeps it" : "keeps itself after 60 s"}`);

	let { link, info, device } = await reachLoader();
	if (trialBlocksUpload(info)) {
		log("the running image is on trial; bringing the confirmed one back first");
		await new LoaderClient(link).restart(RESTART_ROLLBACK);
		await link.close();
		await waitForApp(waitSeconds);
		({ link, info, device } = await reachLoader());
	}
	log(`port:     ${device}`);
	for (const line of describeLoaderInfo(info)) log(`  ${line}`);
	const client = new LoaderClient(link);
	const started = Date.now();
	let report;
	try {
		report = await client.upload(image, { manual, onProgress: progress("upload"), log: (t) => log(`  ${t}`) });
	} catch (e) {
		await link.close();
		throw new Error(`${e.message}. Nothing was committed; the running image stays. Run update again (what arrived is kept).`);
	}
	log(`written:  ${report.writtenChunks} chunks${report.skippedChunks ? `, ${report.skippedChunks} already there` : ""}${report.retries ? `, ${report.retries} retries` : ""}; committed in ${((Date.now() - started) / 1000).toFixed(1)} s`);
	await client.restart(RESTART_BOOT);
	await link.close();
	log("swapping the new image in; the radio restarts by itself (about a minute)");
	const running = await waitForApp(waitSeconds);
	if (running.version !== version) throw new Error(`the radio runs ${running.version}, not ${version}`);
	if (manual) log("check the radio, then: radio.mjs confirm (keep it) or radio.mjs rollback (go back)");
}

async function confirm() {
	const app = await waitForDmm("app");
	if (!app) throw new Error("no radio running DeltaMM found");
	const client = new DeltaMmClient(app.link);
	try {
		await client.confirm();
		log("confirmed");
		log(`loader:   ${describeAppLoader((await client.info()).loader)}`);
	} finally {
		await app.link.close();
	}
}

async function rollback() {
	const loader = await waitForDmm("loader");
	if (loader) {
		await new LoaderClient(loader.link).restart(RESTART_ROLLBACK);
		await loader.link.close();
	} else {
		const app = await waitForDmm("app");
		if (!app) throw new Error("no radio running DeltaMM or its loader found");
		try {
			if (app.info.loader.present && !app.info.loader.previousKept) throw new Error("the radio keeps no previous confirmed image");
			await new DeltaMmClient(app.link).enterLoader(true);
		} finally {
			await app.link.close();
		}
	}
	log("bringing the previous image back; the radio restarts by itself (about a minute)");
	await waitForApp(Number(opt("--wait") ?? 240));
}

async function loaderInfo() {
	if (flag("--enter")) {
		const { link, info, device } = await reachLoader();
		log(`port:     ${device}`);
		for (const line of describeLoaderInfo(info)) log(`  ${line}`);
		log("the loader restarts the radio by itself after 60 s without the PC");
		await link.close();
		return;
	}
	const loader = await waitForDmm("loader");
	if (loader) {
		log(`port:     ${loader.device}`);
		for (const line of describeLoaderInfo(loader.info)) log(`  ${line}`);
		await loader.link.close();
		return;
	}
	const app = await waitForDmm("app");
	if (!app) throw new Error("no radio running DeltaMM or its loader found");
	log(`port:     ${app.device}`);
	log(`DeltaMM:  ${app.info.version}`);
	log(`loader:   ${describeAppLoader(app.info.loader)}`);
	await app.link.close();
}

const commands = {
	update,
	prefs,
	"set-offset": setOffset,
	confirm,
	rollback,
	"loader-info": loaderInfo,
	ports: async () => {
		for (const p of radioPorts()) log(`${p.device}  interface ${p.iface}  serial "${p.serial}"  ${p.product}`);
	},
	identify: () => withCps(async () => {}),
	backup: () =>
		withCps(async (client, id) => {
			const kind = opt("--kind");
			const parts = flag("--quick") ? D878UV2_PARTS.filter((p) => p.name !== "system-area") : D878UV2_PARTS;
			const backup = kind
				? await readBackupOfKind(client, id, { kind, onPart: (n) => log(`  part ${n}`), onProgress: progress("backup"), onCodeplugProgress: progress("codeplug") })
				: await readBackup(client, id, { parts, onPart: (n) => log(`  part ${n}`), onProgress: progress("backup") });
			log(`verified: ${backup.verified}; problems: ${backup.problems.join("; ") || "none"}; warnings: ${backup.warnings.join("; ") || "none"}`);
			log(`radio id ${backup.radioId}`);
			const file = await makeBackupFile(backup, kind ? {} : { parts });
			const out = args[1] && !args[1].startsWith("--") ? args[1] : kind ? backupFileNameOfKind(backup) : backupFileName(backup);
			fs.writeFileSync(out, file);
			log(`wrote ${out} (${file.length} bytes)`);
		}),
	read: () =>
		withSession(async (session, id) => {
			const img = await readCodeplug(session, { onProgress: progress("read") });
			img.meta = { model: id.model, version: id.version, source: "radio" };
			const m = decode(img);
			log(`channels ${m.channels.length}, zones ${m.zones.length}, contacts ${m.contacts.length}, radio IDs ${m.radioIds?.length}, scan lists ${m.scanLists?.length}, group lists ${m.groupLists?.length}, roaming channels ${m.roamingChannels?.length}, roaming zones ${m.roamingZones?.length}`);
			if (args[1]) {
				fs.writeFileSync(args[1], img.serialize());
				log(`wrote ${args[1]}`);
			}
			return img;
		}),
	"edit-test": async () => {
		const original = await withSession((s) => readCodeplug(s, { onProgress: progress("read") }));
		const m = decode(original);
		const ch = m.channels[0];
		const oldName = ch.name;
		ch.name = (oldName.slice(0, 11) + " WEB").slice(0, 16);
		const edited = encode(m, original.clone());
		const rows = writePlan(edited, original);
		log(`channel 1 "${oldName}" -> "${ch.name}": ${rows.length} rows change`);
		await waitForCps(30);
		const done = await withSession((s) => writeCodeplug(s, edited, original, rows, { onProgress: progress("write") }));
		log(`wrote ${done.written.length} rows in ${done.blocks.length} block(s): ${done.blocks.map((b) => b.toString(16)).join(", ")}`);
		log("written; waiting for the radio to restart");
		await waitForCps(30);
		const after = await withSession((s) => readCodeplug(s, { onProgress: progress("read back") }));
		const m2 = decode(after);
		if (m2.channels[0].name !== ch.name) throw new Error(`read back "${m2.channels[0].name}"`);
		const differing = [...after.addresses()].filter((a) => original.has(a, 16) && !equal(after.get(a, 16), original.get(a, 16)));
		log(`read back: name ok; rows differing from the original: ${differing.map((a) => a.toString(16)).join(", ")}`);
		// restore
		const m3 = decode(after);
		m3.channels[0].name = oldName;
		const restored = encode(m3, after.clone());
		const rows2 = writePlan(restored, after);
		await waitForCps(30);
		const done2 = await withSession((s) => writeCodeplug(s, restored, after, rows2, { onProgress: progress("restore") }));
		log(`restore: wrote ${done2.written.length} rows (${rows2.length} change)`);
		await waitForCps(30);
		await waitForCps(30);
		const final = await withSession((s) => readCodeplug(s));
		const left = [...final.addresses()].filter((a) => original.has(a, 16) && !equal(final.get(a, 16), original.get(a, 16)));
		log(`restored: ${left.length ? "rows still differ: " + left.map((a) => a.toString(16)).join(", ") : "identical to the original read"}`);
	},
};

function printPrefs(p) {
	log(`DeltaMM settings record at 0x${L.DMM_PREFS.toString(16)}: ${p.state}${p.problem ? ` (${p.problem})` : ""}${p.length != null ? `, ${p.length} field bytes` : ""}`);
	if (p.state !== "valid") return;
	for (const f of DMM_FIELDS) log(`  ${f.label.padEnd(32)} ${valueText(f.key, p.values[f.key])}`);
}

async function prefs() {
	const p = decode(await withSession((s) => readCodeplug(s, { onProgress: progress("read") }))).dmmPrefs;
	printPrefs(p);
	return p;
}

async function setOffset() {
	const arg = args[1];
	if (arg == null) throw new Error("set-offset <Hz|default>");
	let hz = null;
	if (arg !== "default") {
		if (!/^[+-]?\d+(\.\d+)?$/.test(arg)) throw new Error(`not a number of hertz: ${arg}`);
		const r = roundOffset(Number(arg));
		if (r.clamped) log(`limited to ${offsetText(r.hz)}`);
		hz = r.hz;
	}
	const original = await withSession((s) => readCodeplug(s, { onProgress: progress("read") }));
	const m = decode(original);
	printPrefs(m.dmmPrefs);
	if (m.dmmPrefs.state === "invalid") throw new Error("the record is not valid; the editor does not overwrite it from here");
	m.dmmPrefs.offsetHz = hz;
	if (!changes(m).dmmPrefs.changed) {
		log("the radio already holds this offset; nothing written");
		return;
	}
	const edited = encode(m, original.clone());
	const rows = writePlan(edited, original);
	log(`frequency offset -> ${hz == null ? "the firmware's default" : `${hz} Hz (applied ${offsetText(hz)})`}: rows ${rows.map((a) => a.toString(16)).join(", ")} change`);
	await waitForCps(30);
	const done = await withSession((s) => writeCodeplug(s, edited, original, rows, { onProgress: progress("write") }));
	log(`wrote ${done.written.length} rows in ${done.blocks.length} block(s): ${done.blocks.map((b) => b.toString(16)).join(", ")}`);
	log("written; waiting for the radio to restart");
	await waitForCps(30);
	const after = await withSession((s) => readCodeplug(s, { onProgress: progress("read back") }));
	const p = decode(after).dmmPrefs;
	printPrefs(p);
	if (p.state !== "valid" && hz != null) throw new Error("read back: no valid record");
	if ((p.offsetHz ?? null) !== hz) throw new Error(`read back offset ${p.offsetHz}, wanted ${hz}`);
	const others = [...after.addresses()].filter(
		(a) => original.has(a, 16) && !rows.includes(a) && !equal(after.get(a, 16), original.get(a, 16)),
	);
	log(`read back: offset ok; other rows differing from the first read: ${others.map((a) => a.toString(16)).join(", ") || "none"}`);
}

/// Waits for the radio's data port after a session: the factory firmware
/// restarts after every END, DeltaMM after END following writes. Does not
/// talk to the radio (a probe would need END, which restarts it again).
async function waitForCps(seconds) {
	await sleep(4000);
	const deadline = Date.now() + seconds * 1000;
	while (Date.now() < deadline) {
		if (radioPorts().some((p) => p.iface === "00")) {
			await sleep(3000);
			return;
		}
		await sleep(500);
	}
	throw new Error("the radio did not come back");
}

const cmd = commands[args[0]] ?? (args[0] === "flash" ? flash : null);
if (!cmd) {
	console.error("commands: ports, identify, backup, read, edit-test, prefs, set-offset, flash, update, confirm, rollback, loader-info");
	process.exit(2);
}
cmd().then(
	() => process.exit(0),
	(e) => {
		console.error(`error: ${e.message}`);
		process.exit(1);
	},
);
