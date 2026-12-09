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
//   radio.mjs flash --release <version> --factory <AnyTone .zip|.CDD>
//   radio.mjs flash --factory-only <AnyTone .zip|.CDD>
//   radio.mjs flash --bin <image.bin> [--factory <file>]
//
// Options: --port <device> (default: the first 28e9:018a data port),
// --wait <s> (flash: wait for a radio in update mode).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NodeSerialLink } from "./node-serial.mjs";
import { sha256, sleep, equal } from "../../static/js/bytes.js";
import { CpsClient, readBackup, readBackupOfKind, makeBackupFile, backupFileName, backupFileNameOfKind, D878UV2_PARTS } from "../../static/js/flasher/backup.js";
import { checkImage, extractBootProgram, fillSlot, findFactoryCdd, findSlot, identifyFactory, IMAGE_LOAD_ADDRESS } from "../../static/js/flasher/combiner.js";
import { UpdateClient, probeUpdateMode } from "../../static/js/flasher/update.js";
import { ProgrammingSession } from "../../static/js/codeplug/protocol.js";
import { readCodeplug, writePlan, writeCodeplug } from "../../static/js/codeplug/plan.js";
import { CodeplugImage } from "../../static/js/codeplug/image.js";
import { decode, encode } from "../../static/js/codeplug/model.js";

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

async function flash() {
	let image;
	let label;
	if (opt("--release")) {
		const releases = JSON.parse(fs.readFileSync(path.join(ROOT, "data/releases.json"), "utf8")).releases;
		const r = releases.find((x) => x.version === opt("--release"));
		if (!r) throw new Error(`no release ${opt("--release")}`);
		image = new Uint8Array(fs.readFileSync(path.join(ROOT, r.file)));
		if (image.length !== r.size || (await sha256(image)) !== r.sha256) throw new Error("release size/SHA-256 mismatch");
		label = `DeltaMM ${r.version}`;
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

const commands = {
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
	console.error("commands: ports, identify, backup, read, edit-test, flash");
	process.exit(2);
}
cmd().then(
	() => process.exit(0),
	(e) => {
		console.error(`error: ${e.message}`);
		process.exit(1);
	},
);
