// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// Backup of the radio's own data (calibration, radio information, the whole
// system area) over the CPS programming protocol, with the radio switched on
// normally. A port of DeltaMM's tools/dmm_radio/cps_client.cpp and backup.cpp:
//
//   "PROGRAM"                     enter programming mode; answer "QX" 06
//   02                            identify; answer 'I', model (7), band code (1), version (6), 06
//   'R' addr:BE32 len:u8          read; answer 'W' addr len data sum 06, where sum
//                                 is the low byte of addr + len + data
//   "END"                         leave; answer 06, then the radio restarts
//
// The backup file is a zip (stored) laid out like a dmm-radio backup folder:
//   <radio id>/<yyyyMMdd-HHmmss>/manifest.json
//   <radio id>/<yyyyMMdd-HHmmss>/<part>.bin
// so it can be unpacked into dmm-radio's backup folder and used by
// `dmm-radio verify` / `flash`. manifest.json has the same fields as dmm-radio's.
//
// Two kinds (readBackupOfKind):
//   quick     radio-info, calibration, calibration-markers (seconds), like
//             `dmm-radio backup --quick`: manifest "complete": false, so
//             `dmm-radio verify` skips the system area and `dmm-radio flash`
//             does not take it as its required full backup.
//   complete  every part, system area included, plus the radio's codeplug read
//             with the codeplug editor's reader, stored next to the parts as
//             codeplug.d878img (CodeplugImage's file, opens in the editor). The
//             codeplug is not one of the manifest's "parts" (dmm-radio would
//             load it as radio data); manifest "codeplug" describes it.
// Both kinds add "kind" to the manifest; dmm-radio ignores fields it does not know.

import { ascii, cString, equal, hex, hexAddress, sha256 } from "../bytes.js";
import { openZip, writeZip } from "./zip.js";
import { CodeplugImage } from "../codeplug/image.js";
import { readCodeplug } from "../codeplug/plan.js";
import { AbortedError, ProgrammingSession } from "../codeplug/protocol.js";

export const ROW_BYTES = 16;
const ACK = 0x06;
const REPLY_TIMEOUT_MS = 1000;
const ROW_ATTEMPTS = 3;

/// Where the D878UVII keeps the data worth saving. The SPI NAND holds 128 KB
/// blocks in A/B copies 0x20000 apart; the programming link always returns the
/// copy marked valid.
export const D878UV2_PARTS = [
	{ name: "radio-info", address: 0x02fa0000, length: 0x800, readTwice: true },
	{ name: "calibration", address: 0x02f60000, length: 0x620, readTwice: true },
	{ name: "calibration-markers", address: 0x02f7fff0, length: 0x10, readTwice: true },
	{ name: "system-area", address: 0x02f00000, length: 0xe0000, readTwice: false },
];
export const BACKUP_MODEL = "D878UV2";

/// Parts only a complete backup has (dmm-radio's fullOnly).
export const FULL_ONLY_PARTS = ["system-area"];
/// What a quick (calibration) backup reads, as `dmm-radio backup --quick`.
export const QUICK_PARTS = D878UV2_PARTS.filter((p) => !FULL_ONLY_PARTS.includes(p.name));
/// The codeplug's file name inside a complete backup's folder.
export const CODEPLUG_FILE = "codeplug.d878img";
export const BACKUP_KINDS = ["quick", "complete"];

const INFO_MODEL_AT = 0x10;
const INFO_SERIAL_AT = 0x30;
const INFO_SERIAL_BYTES = 16;

export class CpsClient {
	constructor(link) {
		this.link = link;
	}

	async enter() {
		this.link.discard();
		await this.link.write(ascii("PROGRAM"));
		const reply = await this.link.read(3, REPLY_TIMEOUT_MS);
		if (!equal(reply, Uint8Array.of(0x51, 0x58, ACK))) {
			throw new Error(`the radio did not enter programming mode (reply ${hex(reply) || "none"})`);
		}
	}

	/// Resolves with { model, bands, version }.
	async identify() {
		await this.link.write(Uint8Array.of(0x02));
		const reply = await this.link.read(16, REPLY_TIMEOUT_MS);
		if (reply.length !== 16 || reply[0] !== 0x49 || reply[15] !== ACK) {
			throw new Error(`unexpected identify reply ${hex(reply) || "(none)"}`);
		}
		return { model: cString(reply.subarray(1, 8)).trim(), bands: reply[8], version: cString(reply.subarray(9, 15)).trim() };
	}

	async #readRow(address) {
		const request = Uint8Array.of(0x52, address >>> 24, (address >>> 16) & 0xff, (address >>> 8) & 0xff, address & 0xff, ROW_BYTES);
		let problem = "";
		for (let attempt = 0; attempt < ROW_ATTEMPTS; attempt++) {
			if (attempt > 0) this.link.discard();
			await this.link.write(request);
			const reply = await this.link.read(ROW_BYTES + 8, REPLY_TIMEOUT_MS);
			if (reply.length !== ROW_BYTES + 8) {
				problem = "timeout";
				continue;
			}
			if (reply[0] !== 0x57 || !equal(reply.subarray(1, 6), request.subarray(1, 6)) || reply[ROW_BYTES + 7] !== ACK) {
				problem = "unexpected reply";
				continue;
			}
			let sum = 0;
			for (let i = 1; i < ROW_BYTES + 6; i++) sum = (sum + reply[i]) & 0xff;
			if (sum !== reply[ROW_BYTES + 6]) {
				problem = "bad checksum";
				continue;
			}
			return reply.slice(6, 6 + ROW_BYTES);
		}
		throw new Error(`read at ${hexAddress(address)} failed: ${problem}`);
	}

	/// Reads @p length bytes at @p address (both multiples of 16).
	async read(address, length, { onProgress, signal } = {}) {
		if (address % ROW_BYTES || length % ROW_BYTES) throw new Error(`reads must be aligned to ${ROW_BYTES} bytes`);
		const out = new Uint8Array(length);
		for (let offset = 0; offset < length; offset += ROW_BYTES) {
			if (signal?.aborted) throw new Error("backup stopped by you");
			out.set(await this.#readRow(address + offset), offset);
			onProgress?.(offset + ROW_BYTES, length);
		}
		return out;
	}

	/// Ends the session; the radio acknowledges, then restarts.
	async leave() {
		await this.link.write(ascii("END"));
		const reply = await this.link.read(1, REPLY_TIMEOUT_MS);
		if (reply.length !== 1 || reply[0] !== ACK) throw new Error("the radio did not acknowledge the end of the session");
	}
}

/// The serial number from the radio-info part, "" when unreadable.
export function backupSerial(data) {
	const info = data.get("radio-info");
	if (!info || info.length < INFO_SERIAL_AT + INFO_SERIAL_BYTES) return "";
	const text = String.fromCharCode(...info.subarray(INFO_SERIAL_AT, INFO_SERIAL_AT + INFO_SERIAL_BYTES));
	return /^[0-9A-Z]{16}$/.test(text) ? text : "";
}

/// Short, stable, non-identifying id: the first 12 hex digits of the SHA-256 of
/// the serial number (or of the calibration when there is none), as dmm-radio.
export async function backupRadioId(data) {
	const serial = backupSerial(data);
	return (await sha256(serial ? ascii(serial) : data.get("calibration") ?? new Uint8Array(0))).slice(0, 12);
}

const allBytes = (b, v) => b.every((x) => x === v);

/// Runs dmm-radio's consistency checks. Returns { problems, warnings }.
export function checkBackup(data, { complete = true, parts = D878UV2_PARTS, model = BACKUP_MODEL } = {}) {
	const problems = [];
	const warnings = [];
	for (const part of parts) {
		const d = data.get(part.name);
		if (!d || d.length !== part.length) problems.push(`${part.name} is missing or has the wrong size`);
	}
	const cal = data.get("calibration") ?? new Uint8Array(0);
	if (allBytes(cal, 0xff) || allBytes(cal, 0)) problems.push("calibration is blank");
	else if (cal.length >= 0x109) {
		if (cal[0x14] !== 0x77 || cal[0x15] !== 0x77) warnings.push("calibration first-run marker not found");
		if (cal[0x108] !== 0x66) warnings.push("calibration timing block marker not found");
	}
	const markers = data.get("calibration-markers");
	if (markers?.length === 16) {
		if (!equal(markers.subarray(12, 16), Uint8Array.of(0x55, 0x55, 0xaa, 0xaa))) problems.push("calibration block is not marked valid");
		if (equal(markers.subarray(8, 12), Uint8Array.of(0xaa, 0xaa, 0x55, 0x55))) problems.push("calibration block is marked superseded");
	}
	const info = data.get("radio-info");
	if (info && info.length >= INFO_MODEL_AT + 7 && String.fromCharCode(...info.subarray(INFO_MODEL_AT, INFO_MODEL_AT + model.length)) !== model) {
		problems.push(`radio-info does not name the model ${model}`);
	}
	if (!backupSerial(data)) warnings.push("radio-info has no readable serial number");
	// The system area contains the other parts; they must agree.
	const area = parts.find((p) => p.name === "system-area");
	const whole = area && data.get(area.name);
	if (complete && area && whole?.length === area.length) {
		for (const part of parts) {
			if (part === area || part.address < area.address || part.address + part.length > area.address + area.length) continue;
			const slice = whole.subarray(part.address - area.address, part.address - area.address + part.length);
			const own = data.get(part.name);
			if (own && !equal(slice, own)) problems.push(`system-area disagrees with ${part.name}`);
		}
	}
	return { problems, warnings };
}

/// Reads every part over an entered, identified session. onPart(name, index,
/// count) before each part; onProgress(done, total) in bytes over the whole
/// backup. Resolves with a backup object:
/// { identity, created: Date, data: Map(name -> bytes), problems, warnings, verified, radioId, serial }.
export async function readBackup(client, identity, { onPart, onProgress, signal, parts = D878UV2_PARTS } = {}) {
	const total = parts.reduce((n, p) => n + p.length * (p.readTwice ? 2 : 1), 0);
	let done = 0;
	const data = new Map();
	const readProblems = [];
	for (const [index, part] of parts.entries()) {
		onPart?.(part.name, index, parts.length);
		const progress = (n) => onProgress?.(done + n, total);
		const first = await client.read(part.address, part.length, { onProgress: progress, signal });
		done += part.length;
		if (part.readTwice) {
			const second = await client.read(part.address, part.length, { onProgress: progress, signal });
			done += part.length;
			if (!equal(first, second)) readProblems.push(`${part.name} read differently twice`);
		}
		data.set(part.name, first);
	}
	return finishBackup({ identity, created: new Date(), data, readProblems, parts });
}

async function finishBackup({ identity, created, data, readProblems = [], parts = D878UV2_PARTS, complete = true }) {
	const { problems, warnings } = checkBackup(data, { parts, complete });
	const all = [...readProblems, ...problems];
	return {
		identity,
		created,
		data,
		problems: all,
		warnings,
		verified: all.length === 0 && data.size > 0,
		complete,
		serial: backupSerial(data),
		radioId: await backupRadioId(data),
	};
}

/// The codeplug of a complete backup: { image (CodeplugImage), bytes (its
/// image file), sha256, rows }.
async function codeplugEntry(image) {
	const bytes = image.serialize();
	return { image, bytes, sha256: await sha256(bytes), rows: image.rows.size };
}

/// Reads a backup of @p kind ("quick" or "complete") over an entered,
/// identified CpsClient; the caller leaves (client.leave()) afterwards, as
/// with readBackup. Resolves with readBackup's object plus kind and codeplug
/// (null when not read). For a quick backup complete is false, as dmm-radio
/// marks its quick backups.
///
/// The codeplug is read in the same program mode as the parts: a
/// ProgrammingSession over the client's link, not entered again and not left
/// (no "END" from it). The factory firmware restarts after "END", so a second
/// session right after would find the radio restarting; DeltaMM leaves program
/// mode on "END" (harmless after reads) and would need "PROGRAM" again. One
/// "END", from the caller, ends both.
///
/// onPart(name) before each part and before "codeplug"; onProgress(done,
/// total) in bytes over the parts; onCodeplugProgress(done, total) in bytes
/// over the codeplug (the total grows once the tables say which entries are in
/// use). A codeplug that cannot be read leaves a warning, not a failure: the
/// radio's own data read before it is complete. Stopping (@p signal) throws.
export async function readBackupOfKind(client, identity, { kind = "complete", onPart, onProgress, onCodeplugProgress, signal, source = "radio" } = {}) {
	if (!BACKUP_KINDS.includes(kind)) throw new Error(`unknown backup kind "${kind}"`);
	const parts = kind === "quick" ? QUICK_PARTS : D878UV2_PARTS;
	const backup = await readBackup(client, identity, { onPart, onProgress, signal, parts });
	backup.kind = kind;
	backup.codeplug = null;
	if (kind === "quick") {
		// Checked without the system area already (it is not in QUICK_PARTS).
		backup.complete = false;
		return backup;
	}
	onPart?.("codeplug", parts.length, parts.length + 1);
	const session = new ProgrammingSession(client.link, { signal });
	session.active = true; // entered by the client
	session.identity = { model: identity.model, band: identity.bands, version: identity.version };
	try {
		const image = await readCodeplug(session, { onProgress: (done, total) => onCodeplugProgress?.(done * ROW_BYTES, total * ROW_BYTES) });
		image.meta = { model: identity.model, version: identity.version, band: identity.bands, source: `${source} (flasher backup)`, savedAt: backup.created.toISOString() };
		backup.codeplug = await codeplugEntry(image);
	} catch (e) {
		if (e instanceof AbortedError || signal?.aborted) throw new Error("backup stopped by you");
		backup.warnings.push(`the codeplug could not be read (${e.message}); the radio's own data is complete`);
	} finally {
		session.active = false; // so nothing sends "END" through it
	}
	return backup;
}

const pad = (n) => String(n).padStart(2, "0");
const stamp = (d) =>
	`${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;

/// The suggested file name for @p backup.
export const backupFileName = (backup) => `D878UVII-backup-${backup.radioId}-${stamp(backup.created)}.zip`;

/// The suggested file name, saying the kind: D878UVII-calibration-backup-… or D878UVII-complete-backup-….
export const backupFileNameOfKind = (backup) =>
	backup.kind ? `D878UVII-${backup.kind === "quick" ? "calibration" : "complete"}-backup-${backup.radioId}-${stamp(backup.created)}.zip` : backupFileName(backup);

/// The backup as a zip file (see the top of this file).
export async function makeBackupFile(backup, { parts = D878UV2_PARTS, tool = "deltamm-web-flasher", toolVersion = "1" } = {}) {
	const folder = `${backup.radioId}/${stamp(backup.created)}`;
	const entries = [];
	const partList = [];
	for (const part of parts) {
		const bytes = backup.data.get(part.name);
		if (!bytes) continue;
		entries.push({ name: `${folder}/${part.name}.bin`, data: bytes });
		partList.push({ name: part.name, file: `${part.name}.bin`, address: hexAddress(part.address), length: bytes.length, sha256: await sha256(bytes) });
	}
	const manifest = {
		tool,
		toolVersion,
		created: backup.created.toISOString().replace(/\.\d{3}Z$/, "Z"),
		model: backup.identity.model,
		radioVersion: backup.identity.version,
		bands: backup.identity.bands,
		radioId: backup.radioId,
		serial: backup.serial,
		complete: backup.complete,
		verified: backup.verified,
		problems: backup.problems,
		warnings: backup.warnings,
		parts: partList,
	};
	// Only for backups of a kind (readBackupOfKind, loadBackupFile), so a
	// readBackup() backup packs exactly as before.
	if (backup.kind) {
		manifest.kind = backup.kind;
		if (backup.kind === "complete") {
			const cp = backup.codeplug;
			manifest.codeplug = cp
				? { file: CODEPLUG_FILE, format: "D878CPLG 1", length: cp.bytes.length, rows: cp.rows, sha256: cp.sha256, opensWith: "the DeltaMM web codeplug editor (Open image)" }
				: null;
			if (cp) entries.push({ name: `${folder}/${CODEPLUG_FILE}`, data: cp.bytes });
		}
	}
	entries.unshift({ name: `${folder}/manifest.json`, data: JSON.stringify(manifest, null, 2) + "\n" });
	return writeZip(entries, backup.created);
}

/// Opens a backup file made by makeBackupFile (or a zip of a dmm-radio backup
/// folder), re-hashes its parts and re-runs the checks. Resolves with a backup
/// object as readBackup gives, plus kind and codeplug (as readBackupOfKind).
/// A quick backup ("complete": false) is checked without the system area, as
/// `dmm-radio verify` does; its complete stays false.
export async function loadBackupFile(source, { parts = D878UV2_PARTS } = {}) {
	const zip = await openZip(source);
	const manifests = zip.entries.filter((e) => /(^|\/)manifest\.json$/.test(e.name));
	if (manifests.length !== 1) throw new Error("this is not a backup file (no single manifest.json in it)");
	const folder = manifests[0].name.slice(0, -"manifest.json".length);
	let m;
	try {
		m = JSON.parse(new TextDecoder().decode(await zip.read(manifests[0])));
	} catch {
		throw new Error("the backup's manifest.json is damaged");
	}
	if (m.model !== BACKUP_MODEL) throw new Error(`the backup is of a ${m.model || "unknown"} radio, not a D878UVII`);
	const data = new Map();
	const hashProblems = [];
	for (const p of m.parts ?? []) {
		const entry = zip.entries.find((e) => e.name === folder + p.file);
		if (!entry) {
			hashProblems.push(`${p.name} is missing`);
			continue;
		}
		const bytes = await zip.read(entry);
		if ((await sha256(bytes)) !== p.sha256) hashProblems.push(`${p.name} does not match its recorded hash`);
		data.set(p.name, bytes);
	}
	const complete = m.complete !== false;
	let codeplug = null;
	if (m.codeplug?.file) {
		const entry = zip.entries.find((e) => e.name === folder + m.codeplug.file);
		if (!entry) hashProblems.push("codeplug is missing");
		else {
			const bytes = await zip.read(entry);
			if ((await sha256(bytes)) !== m.codeplug.sha256) hashProblems.push("codeplug does not match its recorded hash");
			else {
				try {
					codeplug = await codeplugEntry(CodeplugImage.parse(bytes));
				} catch (e) {
					hashProblems.push(`codeplug cannot be opened (${e.message})`);
				}
			}
		}
	}
	const identity = { model: m.model, version: m.radioVersion ?? "", bands: m.bands ?? 0 };
	const checked = complete ? parts : parts.filter((p) => !FULL_ONLY_PARTS.includes(p.name));
	const backup = await finishBackup({ identity, created: new Date(m.created), data, readProblems: hashProblems, parts: checked, complete });
	backup.kind = BACKUP_KINDS.includes(m.kind) ? m.kind : complete ? "complete" : "quick";
	backup.codeplug = codeplug;
	return backup;
}

// What this browser remembers about backups taken (no radio data, only the
// fact, the time and the file name), per radio id.
const STORE_KEY = "deltamm-flasher.backups";

function store() {
	try {
		return globalThis.localStorage ?? null;
	} catch {
		return null;
	}
}

export function rememberedBackups() {
	try {
		return JSON.parse(store()?.getItem(STORE_KEY) ?? "{}") ?? {};
	} catch {
		return {};
	}
}

export function rememberBackup(backup, fileName) {
	const s = store();
	if (!s) return;
	const all = rememberedBackups();
	all[backup.radioId] = { created: backup.created.toISOString(), file: fileName, firmware: backup.identity.version, verified: backup.verified };
	if (backup.kind) all[backup.radioId].kind = backup.kind;
	try {
		s.setItem(STORE_KEY, JSON.stringify(all));
	} catch {
		// Storage full or blocked: the download is what counts.
	}
}
