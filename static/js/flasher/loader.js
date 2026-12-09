// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// Clients for DeltaMM's own framing on the radio's USB port, over a Link
// (../serial.js). A port of DeltaMM's tools/dmm_radio/loader_client.cpp and
// deltamm_client.cpp (services/loader_protocol.h, services/data_link.h,
// docs/loader.md). Every request starts with 0xDD and a letter; numbers are
// little-endian. Every reply is 0xDD, the letter, payload length:u16, the
// payload, a status byte and a CRC-32 (zlib) of everything before it.
//
// The running DeltaMM app (USB serial "DeltaMM", its data port):
//   'i'                    information: storage, version, then the loader status
//                          (present, trial, manual, attempts, allowed attempts,
//                          previous image kept, last fallback; one byte each)
//   'B' request:u8         restart into the loader: 1 wait for the PC, 2 roll back
//   'K'                    confirm the running image
// DeltaMM's loader (loader mode, USB serial "DeltaMM-loader"):
//   'i'                                     information ("DMLD", ...)
//   'e' length:u32                          erase slot B (0 = all of it)
//   'w' offset:u32 length:u16 data crc:u32  program into erased slot B (<= 4 KB), read back
//   'k' offset:u32 length:u32               CRC-32 of a range of slot B
//   'c' length:u32 crc:u32 mode:u8          check slot B's image and commit it (0 automatic, 1 manual)
//   'b' mode:u8 argument:u16                restart: 0 boot, 1 roll back, 2 test swap cut
//
// Safety, as dmm-radio's: upload() refuses an image that is not an app linked
// for the loader's slot (a plain image, the stub, the loader), a loader that
// reports another model or another slot layout, and an image larger than
// slot B; it verifies every chunk (the loader checks the chunk's CRC and reads
// it back), picks up an interrupted upload (chunks already in an otherwise
// erased slot B are checked by CRC and kept), and commits only after the CRC of
// the whole range in slot B matches the image. Nothing is used before the
// commit, so a broken upload leaves the running image as it was.

import { crc32, hexAddress, le16, le32, putLe16, putLe32, sleep } from "../bytes.js";
import { checkSlotImage, readImageInfo, PROBLEM_TEXT, SLOT_A_BASE } from "./loader_images.js";

export const START = 0xdd;
export const CHUNK_BYTES = 4096;
export const EXPECTED_MODEL = "D878UV2";
/// USB serial numbers: the app's ports, and the loader's (docs/loader.md).
export const APP_SERIAL = "DeltaMM";
export const LOADER_SERIAL = "DeltaMM-loader";

export const STATUS = {
	OK: 0,
	BAD_CRC: 1,
	OUT_OF_RANGE: 2,
	FLASH_ERROR: 3,
	VERIFY_FAILED: 4,
	REFUSED: 5,
	IMAGE_REJECTED: 6,
	BAD_REQUEST: 0xfe,
};
/// The app's data protocol: refused (no loader, or busy).
export const APP_REFUSED = 6;

/// Commit modes: the new image confirms itself after 60 s, or only when the PC confirms it.
export const COMMIT_AUTOMATIC = 0;
export const COMMIT_MANUAL = 1;
/// Restart modes for 'b'.
export const RESTART_BOOT = 0;
export const RESTART_ROLLBACK = 1;
export const RESTART_SWAP_CUT = 2;

/// Slot states in the boot record.
export const SLOT = { EMPTY: 0, CONFIRMED: 1, TRIAL: 2, FAILED: 3, COMMITTED: 4 };

// Erasing slot B takes up to about 2 s per 4 KB in the worst case.
const ERASE_TIMEOUT_MS = 120000;
const WRITE_TIMEOUT_MS = 3000;
const CHECKSUM_TIMEOUT_MS = 5000;
const COMMIT_TIMEOUT_MS = 20000;
const WRITE_ATTEMPTS = 4;

const STATUS_TEXT = {
	0: "ok",
	1: "data checksum wrong",
	2: "out of range",
	3: "flash error (not erased?)",
	4: "read back differs",
	5: "refused in this state",
	6: "image rejected",
	0xfe: "bad request",
};

export const statusText = (status) => STATUS_TEXT[status] ?? `status ${status}`;
export const problemText = (problem) => PROBLEM_TEXT[problem] ?? `problem ${problem}`;

export function slotStateName(state) {
	return ["empty", "confirmed", "on trial", "failed", "downloaded, waiting to go in"][state] ?? `state ${state}`;
}

export function fallbackName(fallback) {
	return (
		[
			"none",
			"the new image used its starts without being confirmed",
			"the new image failed its check",
			"asked for",
			"no image in the run slot",
		][fallback] ?? `reason ${fallback}`
	);
}

export function stayReasonName(reason) {
	return ["-", "asked for", "force key held at power-on", "no image to start", "flash error"][reason] ?? "-";
}

/// No valid reply: nothing came, it was garbled or cut short, or the port is gone.
export class LinkError extends Error {
	constructor(message) {
		super(message);
		this.name = "LinkError";
	}
}

/// A valid reply with a status other than ok. status: the status byte;
/// problem: the loader's reason code when it rejected an image (else 0).
export class LoaderError extends Error {
	constructor(message, status, problem = 0) {
		super(message);
		this.name = "LoaderError";
		this.status = status;
		this.problem = problem;
	}
}

/// A request: 0xDD, the letter, the argument bytes.
export function request(op, args = []) {
	const out = new Uint8Array(2 + args.length);
	out[0] = START;
	out[1] = op.charCodeAt(0);
	out.set(args, 2);
	return out;
}

const u32 = (v) => {
	const b = new Uint8Array(4);
	putLe32(b, 0, v >>> 0);
	return b;
};
const u16 = (v) => {
	const b = new Uint8Array(2);
	putLe16(b, 0, v);
	return b;
};
const join = (...parts) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
};

/// A reply as the radio sends it (for the simulator and the tests).
export function encodeReply(op, payload, status) {
	const out = new Uint8Array(4 + payload.length + 5);
	out[0] = START;
	out[1] = typeof op === "string" ? op.charCodeAt(0) : op;
	putLe16(out, 2, payload.length);
	out.set(payload, 4);
	out[4 + payload.length] = status;
	putLe32(out, 5 + payload.length, crc32(out.subarray(0, 5 + payload.length)));
	return out;
}

/// One request and its reply: checks the reply's letter, length and CRC.
/// Resolves with { payload, status }; throws LinkError without a valid reply.
export async function dmmExchange(link, req, timeoutMs) {
	if (link.closed) throw new LinkError("the radio's port is gone");
	link.discard();
	try {
		await link.write(req);
	} catch (e) {
		throw new LinkError(`the radio's port is gone (${e.message})`);
	}
	const header = await link.read(4, timeoutMs);
	if (header.length < 4 || header[0] !== START || header[1] !== req[1]) {
		if (link.closed) throw new LinkError("the radio's port is gone");
		throw new LinkError(header.length === 0 ? "no reply (is this DeltaMM's port?)" : "garbled reply");
	}
	const length = le16(header, 2);
	const rest = await link.read(length + 5, timeoutMs + Math.floor(length / 50));
	if (rest.length < length + 5) throw new LinkError("reply cut short");
	const body = join(header, rest.subarray(0, length + 1));
	if (crc32(body) !== le32(rest, length + 1)) throw new LinkError("reply checksum wrong");
	return { payload: rest.slice(0, length), status: rest[length] };
}

// Reads a length-prefixed text at @p at; returns [text, next] or null.
function takeText(p, at) {
	if (at >= p.length) return null;
	const n = p[at];
	if (at + 1 + n > p.length) return null;
	return [String.fromCharCode(...p.subarray(at + 1, at + 1 + n)), at + 1 + n];
}

const startsWithDmld = (p) => p.length >= 4 && p[0] === 0x44 && p[1] === 0x4d && p[2] === 0x4c && p[3] === 0x44;

/// Decodes the loader's information reply, or null when it is not one.
export function parseLoaderInfo(p) {
	if (!startsWithDmld(p) || p.length < 6) return null;
	const info = { protocol: p[4] };
	const model = takeText(p, 5);
	const version = model && takeText(p, model[1]);
	if (!version) return null;
	info.model = model[0];
	info.version = version[0];
	let at = version[1];
	if (at + 16 > p.length) return null;
	info.slotA = le32(p, at);
	info.slotASize = le32(p, at + 4);
	info.slotB = le32(p, at + 8);
	info.slotBSize = le32(p, at + 12);
	at += 16;
	for (const name of ["a", "b"]) {
		if (at + 10 > p.length) return null;
		const slot = { state: p[at], manual: p[at + 1] !== 0, length: le32(p, at + 2), crc: le32(p, at + 6) };
		at += 10;
		const text = takeText(p, at);
		if (!text) return null;
		slot.version = text[0];
		at = text[1];
		info[name] = slot;
	}
	if (at + 5 > p.length) return null;
	info.attempts = p[at];
	info.maxAttempts = p[at + 1];
	info.fallback = p[at + 2];
	info.swapActive = p[at + 3] !== 0;
	info.stayReason = p[at + 4];
	return info;
}

/// Decodes the app's information reply, or null when it is not one.
export function parseAppInfo(p) {
	if (p.length < 10 || p.length < 10 + p[9]) return null;
	const versionLength = p[9];
	const remapped = le16(p, 7);
	const info = {
		storagePresent: p[0] !== 0,
		maker: p[1],
		device: p[2],
		storageBytes: le32(p, 3),
		remappedBlocks: remapped >= 0x8000 ? remapped - 0x10000 : remapped,
		version: String.fromCharCode(...p.subarray(10, 10 + versionLength)),
		loader: { present: false, trial: false, manual: false, attempts: 0, maxAttempts: 0, previousKept: false, fallback: 0 },
	};
	const l = p.subarray(10 + versionLength);
	if (l.length >= 7 && l[0] !== 0) {
		info.loader = { present: true, trial: l[1] !== 0, manual: l[2] !== 0, attempts: l[3], maxAttempts: l[4], previousKept: l[5] !== 0, fallback: l[6] };
	}
	return info;
}

/// Asks with an information request what answers on @p link. Resolves with
/// { kind: "loader", info } (DeltaMM's loader), { kind: "app", info } (a
/// running DeltaMM) or null (no valid reply: the factory firmware, update mode,
/// DeltaMM's log port, or nothing).
export async function probeDmm(link, { timeoutMs = 400 } = {}) {
	try {
		const { payload, status } = await dmmExchange(link, request("i"), timeoutMs);
		if (status !== 0) return null;
		if (startsWithDmld(payload)) {
			const info = parseLoaderInfo(payload);
			return info ? { kind: "loader", info } : null;
		}
		const info = parseAppInfo(payload);
		return info ? { kind: "app", info } : null;
	} catch (e) {
		if (e instanceof LinkError) return null;
		throw e;
	}
}

/// Client for the loader's protocol, in loader mode.
export class LoaderClient {
	constructor(link) {
		this.link = link;
	}

	async #call(req, timeoutMs) {
		const { payload, status } = await dmmExchange(this.link, req, timeoutMs);
		if (status !== STATUS.OK) {
			const problem = status === STATUS.IMAGE_REJECTED && payload.length ? payload[0] : 0;
			throw new LoaderError(statusText(status) + (problem ? `: ${problemText(problem)}` : ""), status, problem);
		}
		return payload;
	}

	/// The loader's information (parseLoaderInfo's fields).
	async info({ timeoutMs = 1000 } = {}) {
		const info = parseLoaderInfo(await this.#call(request("i"), timeoutMs));
		if (!info) throw new LinkError("not a DeltaMM loader information reply");
		return info;
	}

	/// Erases the first @p length bytes of slot B (0 = all of it).
	async erase(length) {
		await this.#call(request("e", u32(length)), ERASE_TIMEOUT_MS);
	}

	/// Programs @p data (a multiple of 4 bytes, at most 4 KB) at @p offset in
	/// slot B. @p badCrc (tests) sends a wrong CRC.
	async write(offset, data, { badCrc = false } = {}) {
		const crc = (crc32(data) ^ (badCrc ? 1 : 0)) >>> 0;
		await this.#call(request("w", join(u32(offset), u16(data.length), data, u32(crc))), WRITE_TIMEOUT_MS);
	}

	/// The CRC-32 of @p length bytes of slot B at @p offset.
	async checksum(offset, length) {
		const payload = await this.#call(request("k", join(u32(offset), u32(length))), CHECKSUM_TIMEOUT_MS);
		if (payload.length !== 4) throw new LinkError("unexpected checksum reply");
		return le32(payload, 0);
	}

	/// Commits the image in slot B; @p manual: only the PC confirms it.
	async commit(length, crc, manual) {
		await this.#call(request("c", join(u32(length), u32(crc), [manual ? COMMIT_MANUAL : COMMIT_AUTOMATIC])), COMMIT_TIMEOUT_MS);
	}

	/// Restarts: mode 0 boot, 1 roll back, 2 test swap cut after @p argument steps.
	async restart(mode = RESTART_BOOT, argument = 0) {
		await this.#call(request("b", join([mode], u16(argument))), 2000);
	}

	/// Puts @p image into slot B and commits it, picking up what an earlier,
	/// broken upload already wrote when slot B is otherwise erased. Throws when
	/// anything fails; nothing is committed then. Resolves with a report
	/// { skippedChunks, writtenChunks, retries, erased, crc }.
	/// options: manual (only the PC confirms the new image), onProgress(done,
	/// total), signal (stops before the next chunk), log(text), corruptChunk
	/// (tests: send that chunk once with a wrong CRC).
	async upload(image, { manual = true, onProgress, signal, log, corruptChunk = -1 } = {}) {
		const problem = checkSlotImage(image);
		if (problem) throw new LoaderError(`refusing to upload: ${problem}`, -1);
		const before = await this.info();
		if (before.model !== EXPECTED_MODEL) {
			throw new LoaderError(`refusing to upload: the loader reports the model "${before.model}", not ${EXPECTED_MODEL}`, -1);
		}
		const linked = readImageInfo(image).base;
		if (before.slotA !== linked || before.slotA !== SLOT_A_BASE) {
			throw new LoaderError(`refusing to upload: the loader's run slot is at ${hexAddress(before.slotA)}, the image is linked for ${hexAddress(linked)}`, -1);
		}
		if (image.length > before.slotBSize) {
			throw new LoaderError(`the image is ${image.length} bytes, more than the spare slot's ${before.slotBSize}`, -1);
		}
		if (before.b.state === SLOT.CONFIRMED && before.a.state !== SLOT.CONFIRMED) {
			throw new LoaderError("the spare slot holds the only confirmed image: confirm the running image or roll back first", STATUS.REFUSED);
		}
		const report = { skippedChunks: 0, writtenChunks: 0, retries: 0, erased: false, crc: crc32(image) };
		const chunks = Math.ceil(image.length / CHUNK_BYTES);
		const chunkOf = (c) => image.subarray(c * CHUNK_BYTES, Math.min(image.length, (c + 1) * CHUNK_BYTES));
		const erasedCrc = (n) => crc32(new Uint8Array(n).fill(0xff));
		const done = new Array(chunks).fill(false);
		const stopped = () => {
			if (signal?.aborted) throw new LoaderError("stopped by you; nothing was committed, the running image stays", -1);
		};

		// An erased slot B may already hold part of this image from a broken
		// upload: keep the chunks that match, write the erased ones.
		let needErase = before.b.state !== SLOT.EMPTY;
		for (let c = 0; c < chunks && !needErase; c++) {
			stopped();
			const chunk = chunkOf(c);
			const crc = await this.checksum(c * CHUNK_BYTES, chunk.length);
			if (crc === crc32(chunk)) {
				done[c] = true;
				report.skippedChunks++;
			} else if (crc !== erasedCrc(chunk.length)) {
				needErase = true;
			}
		}
		if (report.skippedChunks && !needErase) log?.(`${report.skippedChunks} of ${chunks} chunks are already in the spare slot`);

		for (let round = 0; round < 2; round++) {
			if (needErase) {
				stopped();
				log?.("Erasing the spare slot");
				try {
					await this.erase(image.length);
				} catch (e) {
					e.message = `erasing the spare slot: ${e.message}`;
					throw e;
				}
				report.erased = true;
				report.skippedChunks = 0;
				done.fill(false);
				needErase = false;
			}
			const total = image.length;
			let sent = done.reduce((n, d, c) => n + (d ? chunkOf(c).length : 0), 0);
			onProgress?.(sent, total);
			let restartRound = false;
			for (let c = 0; c < chunks && !restartRound; c++) {
				if (done[c]) continue;
				stopped();
				const offset = c * CHUNK_BYTES;
				const chunk = chunkOf(c); // slot images are whole words long
				let last = null;
				for (let attempt = 0; attempt < WRITE_ATTEMPTS && !done[c]; attempt++) {
					try {
						await this.write(offset, chunk, { badCrc: c === corruptChunk && attempt === 0 });
						done[c] = true;
						break;
					} catch (e) {
						last = e;
						report.retries++;
						if (this.link.closed) throw new LinkError(`the connection to the radio was lost at ${hexAddress(offset)} of the spare slot; nothing was committed`);
						const status = e instanceof LinkError ? -1 : e.status;
						if (![STATUS.BAD_CRC, -1, STATUS.VERIFY_FAILED, STATUS.FLASH_ERROR].includes(status)) {
							e.message = `writing at 0x${offset.toString(16)}: ${e.message}`;
							throw e;
						}
						// Whatever got programmed: the chunk, nothing, or a part,
						// which needs the slot erased again.
						this.link.discard();
						let crc = null;
						try {
							crc = await this.checksum(offset, chunk.length);
						} catch (ce) {
							if (this.link.closed) throw new LinkError(`the connection to the radio was lost; nothing was committed`);
							last = ce;
						}
						if (crc === crc32(chunk)) done[c] = true;
						else if (crc !== null && crc !== erasedCrc(chunk.length)) {
							restartRound = true;
							break;
						}
					}
				}
				if (restartRound) break;
				if (!done[c]) throw new LoaderError(`writing at 0x${offset.toString(16)} failed: ${last?.message ?? "no reply"}`, last?.status ?? -1);
				report.writtenChunks++;
				sent += chunk.length;
				onProgress?.(sent, total);
			}
			if (restartRound) {
				needErase = true;
				continue;
			}
			// The whole range, before anything is committed.
			stopped();
			const whole = await this.checksum(0, image.length);
			if (whole !== report.crc) {
				throw new LoaderError(`the spare slot's CRC-32 ${whole.toString(16)} differs from the image's ${report.crc.toString(16)}; nothing was committed`, STATUS.VERIFY_FAILED);
			}
			try {
				await this.commit(image.length, report.crc, manual);
			} catch (e) {
				e.message = `commit: ${e.message}`;
				throw e;
			}
			return report;
		}
		throw new LoaderError("the spare slot could not be written", STATUS.FLASH_ERROR);
	}
}

/// Client for the running DeltaMM app's data protocol (the loader requests).
export class DeltaMmClient {
	constructor(link) {
		this.link = link;
	}

	/// { version, storagePresent, maker, device, storageBytes, remappedBlocks, loader }
	async info({ timeoutMs = 1000 } = {}) {
		const { payload, status } = await dmmExchange(this.link, request("i"), timeoutMs);
		const info = status === 0 ? parseAppInfo(payload) : null;
		if (!info) throw new LinkError(startsWithDmld(payload) ? "this is DeltaMM's loader, not the running DeltaMM" : "unexpected information reply");
		return info;
	}

	/// Asks the image to restart into the loader: to wait for the PC, or (@p rollback) to bring the previous image back.
	async enterLoader(rollback = false) {
		const { status } = await dmmExchange(this.link, Uint8Array.of(START, 0x42, rollback ? 2 : 1), 1000);
		if (status !== 0) {
			throw new LoaderError(
				status === STATUS.BAD_REQUEST
					? "this DeltaMM version cannot restart into the loader"
					: "the radio refused: no loader installed, or busy (transmitting, writing the codeplug)",
				status,
			);
		}
	}

	/// Confirms the running image (keeps it).
	async confirm() {
		const { status } = await dmmExchange(this.link, request("K"), 2000);
		if (status !== 0) {
			throw new LoaderError(status === STATUS.BAD_REQUEST ? "this DeltaMM version has no confirmation" : "the radio did not confirm (no loader installed?)", status);
		}
	}
}

/// The loader state of a running DeltaMM in words (dmm-radio's printLoaderState).
export function describeAppLoader(l) {
	if (!l?.present) return "no DeltaMM loader";
	let text = `image ${l.trial ? "on trial" : "confirmed"}`;
	if (l.trial) text += ` (${l.manual ? "stays only when confirmed" : "confirms itself after 60 s"}), start ${l.attempts} of ${l.maxAttempts}`;
	text += `; previous image ${l.previousKept ? "kept (rollback possible)" : "not kept"}`;
	if (l.fallback) text += `; last fallback: ${fallbackName(l.fallback)}`;
	return text;
}

/// The loader's information in lines (dmm-radio's printLoaderInfo).
export function describeLoaderInfo(i) {
	const lines = [`DeltaMM loader ${i.version}, protocol ${i.protocol}, ${i.model}`, `Waiting: ${stayReasonName(i.stayReason)}`];
	for (const [name, s] of [["Run slot", i.a], ["Spare slot", i.b]]) {
		let line = `${name}: ${slotStateName(s.state)}`;
		if (s.state !== SLOT.EMPTY) {
			line += `, ${s.length} bytes, CRC ${s.crc.toString(16)}${s.version ? `, version ${s.version}` : ""}`;
			if (s.state === SLOT.TRIAL || s.state === SLOT.COMMITTED) line += s.manual ? ", confirmed by the PC" : ", confirms itself";
		}
		lines.push(line);
	}
	if (i.a.state === SLOT.TRIAL) lines.push(`Trial: start ${i.attempts} of ${i.maxAttempts}`);
	if (i.fallback) lines.push(`Fallback: ${fallbackName(i.fallback)}`);
	return lines;
}

/// True when slot B holds the only confirmed image and slot A a trial: the
/// trial must be confirmed or rolled back before an upload (it would erase slot B).
export const trialBlocksUpload = (info) => info.a.state === SLOT.TRIAL && info.b.state === SLOT.CONFIRMED;

/// Waits @p ms, or less when @p signal aborts.
export function pause(ms, signal) {
	if (!signal) return sleep(ms);
	return new Promise((resolve) => {
		const t = setTimeout(resolve, ms);
		signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
	});
}
