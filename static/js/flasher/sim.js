// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// A simulated D878UVII for the practice mode (flash/#sim) and the tests: the
// programming protocol (for the backup) while it is switched on normally, the
// boot loader's update protocol while it is in update mode. Also synthetic
// stand-ins for a DeltaMM release image and an AnyTone firmware .zip, so the
// whole flow can be clicked through without a radio and without AnyTone's
// files. None of the synthetic bytes are AnyTone's: they come from a seeded
// pseudo-random generator. Its codeplug (for the complete backup) is the
// codeplug editor's practice codeplug (codeplug/fakeradio.js).
//
// It can also run DeltaMM (firmware "dmm"), or DeltaMM with its loader
// (firmware "loader"): the app answers DeltaMM's data protocol (information
// with the loader status, restart into the loader, confirm), and SimLoader
// plays the loader (after tools/loader_sim in DeltaMM): its boot decisions,
// the trial with its 3 starts, the swap, roll back, and loader mode with the
// loader's PC protocol (information, erase, write, range CRC, commit, restart).
// Writing a first-install image (stub + app + loader) in update mode installs
// the loader. Images whose version contains "crash" fail at every start.

import { ascii, crc32, equal, le16, le32, putLe16, putLe32, sha256, sleep } from "../bytes.js";
import { FakeLink } from "../serial.js";
import { IMAGE_LOAD_ADDRESS, IMAGE_MAX_BYTES, SLOT_BYTES, SLOT_CAPACITY, SLOT_HEADER_BYTES, SLOT_MAGIC, SLOT_VERSION, findSlot } from "./combiner.js";
import {
	INFO_BYTES, INFO_MAGIC, INFO_OFFSET, INFO_VERSION_BYTES, KIND, LOADER_BASE, LOADER_END, SECTOR_BYTES, SLOT_A_BASE, SLOT_A_END,
	SLOT_B_BASE, SLOT_CAPACITY as SLOT_B_BYTES, STUB_BASE, installImageApp, isLoaderInstallImage, readImageInfo, slotProblem,
} from "./loader_images.js";
import { encodeReply, START } from "./loader.js";
import { writeZip } from "./zip.js";
import { sampleImage } from "../codeplug/fakeradio.js";

/// Deterministic pseudo-random bytes (xorshift32).
export function pseudoRandom(length, seed = 1) {
	const out = new Uint8Array(length);
	let x = seed >>> 0 || 1;
	for (let i = 0; i < length; i++) {
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		out[i] = x & 0xff;
	}
	return out;
}

/// A synthetic firmware image: valid vector table, a boot slot at @p slotAt
/// (or none when slotAt is null), @p program in it when given.
export function makeSimImage({ size = 640 * 1024, slotAt = 0x40000, program = null, seed = 7 } = {}) {
	const image = pseudoRandom(size, seed);
	putLe32(image, 0, 0x20018000); // initial stack pointer
	putLe32(image, 4, (IMAGE_LOAD_ADDRESS + 0x1c1) >>> 0); // reset handler (Thumb)
	if (slotAt !== null) {
		image.set(SLOT_MAGIC, slotAt);
		putLe32(image, slotAt + 16, SLOT_VERSION);
		putLe32(image, slotAt + 20, SLOT_CAPACITY);
		putLe32(image, slotAt + 24, program ? SLOT_CAPACITY : 0);
		putLe32(image, slotAt + 28, program ? crc32(program) : 0);
		image.fill(0, slotAt + SLOT_HEADER_BYTES, slotAt + SLOT_BYTES);
		if (program) image.set(program, slotAt + SLOT_HEADER_BYTES);
	}
	return image;
}

// An image info block at INFO_OFFSET: kind, linked for @p base, @p length long, @p version.
function putInfo(image, kind, base, version) {
	putLe32(image, INFO_OFFSET, INFO_MAGIC);
	putLe32(image, INFO_OFFSET + 4, kind);
	putLe32(image, INFO_OFFSET + 8, base);
	putLe32(image, INFO_OFFSET + 12, (base + image.length) >>> 0);
	image.fill(0, INFO_OFFSET + 16, INFO_OFFSET + INFO_BYTES);
	image.set(ascii(version).subarray(0, INFO_VERSION_BYTES - 1), INFO_OFFSET + 16);
}

function makeSimPart(kind, base, size, seed, version) {
	const image = pseudoRandom(size, seed);
	putLe32(image, 0, 0x20016f00); // initial stack pointer, below the hand-over block
	putLe32(image, 4, (base + INFO_OFFSET + INFO_BYTES + 1) >>> 0); // reset handler (Thumb), after the info block
	putInfo(image, kind, base, version);
	return image;
}

/// A synthetic app image for the loader's slot (deltamm_loader_slot.bin):
/// linked for slot A, with an info block and a boot slot at @p slotAt (empty,
/// or holding @p program).
export function makeSimSlotImage({ size = 320 * 1024, version = "0.0.0-practice", slotAt = Math.min(0x20000, (size >>> 1) & ~3), program = null, seed = 21 } = {}) {
	const image = makeSimImage({ size, slotAt, program, seed });
	putLe32(image, 0, 0x20016f00);
	putLe32(image, 4, (SLOT_A_BASE + INFO_OFFSET + INFO_BYTES + 1) >>> 0);
	putInfo(image, KIND.APP, SLOT_A_BASE, version);
	return image;
}

/// A synthetic stub (dmm_stub.bin) and loader (dmm_loader.bin), without a boot slot.
export const makeSimStub = ({ version = "0.0.0-practice" } = {}) => makeSimPart(KIND.STUB, STUB_BASE, 1752, 31, version);
export const makeSimLoaderImage = ({ version = "0.0.0-practice" } = {}) => makeSimPart(KIND.LOADER, LOADER_BASE, 13460, 32, version);

// ---------------------------------------------------------------- the loader

const SLOT = { EMPTY: 0, CONFIRMED: 1, TRIAL: 2, FAILED: 3, COMMITTED: 4 };
const MODE = { AUTOMATIC: 0, MANUAL: 1 };
const FALLBACK = { NONE: 0, ATTEMPTS_USED: 1, CHECK_FAILED: 2, REQUESTED: 3, NO_IMAGE: 4 };
const STAY = { NONE: 0, REQUESTED: 1, FORCE_KEY: 2, NOTHING_BOOTABLE: 3, FLASH_ERROR: 4 };
const ST = { OK: 0, BAD_CRC: 1, OUT_OF_RANGE: 2, FLASH_ERROR: 3, VERIFY_FAILED: 4, REFUSED: 5, IMAGE_REJECTED: 6, BAD_REQUEST: 0xfe };
const MAX_ATTEMPTS = 3;
const emptySlot = () => ({ state: SLOT.EMPTY, mode: MODE.AUTOMATIC, length: 0, crc: 0 });
const sectorsFor = (bytes) => Math.ceil(bytes / SECTOR_BYTES);

/// DeltaMM's loader on a simulated flash: slot A and slot B as bytes, the boot
/// record as its state (services/boot_loader.cpp's decisions; a swap is done at
/// once, as if never cut short). record null: an empty record, which the next
/// start fills by adopting slot A's image (as after the first install).
export class SimLoader {
	slotA = new Uint8Array(SLOT_A_END - SLOT_A_BASE).fill(0xff);
	slotB = new Uint8Array(SLOT_B_BYTES).fill(0xff);
	record = null;
	stay = STAY.NONE;
	model = "D878UV2";
	version = "0.0.0-practice";
	/// Every boot decision taken, for the tests and the practice log.
	events = [];

	/// @p app: the image the first install put into slot A.
	constructor({ app = null, ...options } = {}) {
		Object.assign(this, options);
		if (app) this.slotA.set(app);
	}

	get state() {
		return this.record;
	}

	#slotBytes(b) {
		return b ? this.slotB : this.slotA;
	}

	slotGood(b, full) {
		const r = b ? this.record.b : this.record.a;
		if (r.state === SLOT.EMPTY || r.state === SLOT.FAILED) return false;
		return slotProblem(this.#slotBytes(b), r.length, full ? r.crc : null) === 0;
	}

	#adopt() {
		const s = { a: emptySlot(), b: emptySlot(), attempts: 0, lastFallback: FALLBACK.NONE };
		const info = readImageInfo(this.slotA);
		if (info && info.end > info.base) {
			const length = (info.end - info.base) >>> 0;
			if (slotProblem(this.slotA, length) === 0) s.a = { state: SLOT.CONFIRMED, mode: MODE.AUTOMATIC, length, crc: crc32(this.slotA.subarray(0, length)) };
		}
		this.record = s;
		this.events.push(s.a.state === SLOT.CONFIRMED ? "adopted the image in slot A" : "empty record, no image in slot A");
	}

	#decide(s, d) {
		const spareGood = s.b.state === SLOT.CONFIRMED && d.bGood;
		if (d.request === "stay") return { action: "loader", stay: STAY.REQUESTED };
		if (d.forceKey) return { action: "loader", stay: STAY.FORCE_KEY };
		if (d.request === "rollback" && spareGood) return { action: "rollback", reason: FALLBACK.REQUESTED };
		if (s.b.state === SLOT.COMMITTED) return { action: d.bGood ? "install" : "discard" };
		if (s.a.state === SLOT.TRIAL) {
			let why;
			if (!d.aGood) why = FALLBACK.CHECK_FAILED;
			else if (s.attempts >= MAX_ATTEMPTS) why = FALLBACK.ATTEMPTS_USED;
			else return { action: "trial" };
			return { action: spareGood ? "revert" : "fail", reason: why };
		}
		if (s.a.state === SLOT.CONFIRMED) {
			if (d.aGood) return { action: "confirmed" };
			return spareGood ? { action: "revert", reason: FALLBACK.CHECK_FAILED } : { action: "loader", stay: STAY.NOTHING_BOOTABLE };
		}
		return spareGood ? { action: "revert", reason: FALLBACK.NO_IMAGE } : { action: "loader", stay: STAY.NOTHING_BOOTABLE };
	}

	#spareMatters(s, d) {
		if (s.b.state === SLOT.COMMITTED) return true;
		if (s.b.state !== SLOT.CONFIRMED) return false;
		if (d.request === "rollback") return true;
		if (s.a.state === SLOT.TRIAL) return !d.aGood || s.attempts >= MAX_ATTEMPTS;
		if (s.a.state === SLOT.CONFIRMED) return !d.aGood;
		return true;
	}

	// The swap and what its end entry does to the record (boot_record.cpp's apply).
	#swap(kind, reason) {
		const s = this.record;
		const sectors = Math.max(s.a.state === SLOT.EMPTY ? 0 : sectorsFor(s.a.length), sectorsFor(s.b.length));
		if (sectors === 0 || sectors > SLOT_B_BYTES / SECTOR_BYTES) return false;
		const n = sectors * SECTOR_BYTES;
		const oldA = this.slotA.slice(0, n);
		this.slotA.set(this.slotB.subarray(0, n), 0);
		this.slotB.set(oldA, 0);
		const [recA, recB] = [s.a, s.b];
		s.a = { ...recB };
		s.b = { ...recA };
		if (kind === "install") {
			s.a.state = SLOT.TRIAL;
			if (recA.state !== SLOT.CONFIRMED && recA.state !== SLOT.EMPTY) s.b.state = SLOT.FAILED;
		} else if (kind === "revert") {
			s.a.state = SLOT.CONFIRMED;
			if (recA.state !== SLOT.EMPTY) s.b.state = SLOT.FAILED;
			s.lastFallback = reason;
		} else {
			s.a.state = SLOT.CONFIRMED;
			if (recA.state !== SLOT.CONFIRMED && recA.state !== SLOT.EMPTY) s.b.state = SLOT.FAILED;
			s.lastFallback = FALLBACK.REQUESTED;
		}
		s.attempts = 0;
		this.events.push(`swap: ${kind}`);
		return true;
	}

	/// One start of the loader (Loader::boot). @p request: "none", "stay" or
	/// "rollback" (the hand-over block); @p forceKey: PTT + PF1 held.
	/// Resolves with { outcome: "app" | "loader" | "reset", stay }.
	boot({ request = "none", forceKey = false } = {}) {
		if (!this.record) this.#adopt();
		for (let pass = 0; pass < 8; pass++) {
			const s = this.record;
			const d = { request, forceKey };
			d.aGood = this.slotGood(false, s.a.state === SLOT.TRIAL && s.attempts === 0);
			d.bGood = this.#spareMatters(s, d) && this.slotGood(true, true);
			const decision = this.#decide(s, d);
			switch (decision.action) {
				case "loader":
					this.stay = decision.stay;
					this.events.push(`loader mode (${decision.stay})`);
					return { outcome: "loader", stay: decision.stay };
				case "confirmed":
					this.events.push("start the confirmed image");
					return { outcome: "app", stay: STAY.NONE };
				case "trial":
					s.attempts++;
					this.events.push(`start the trial image, start ${s.attempts} of ${MAX_ATTEMPTS}`);
					return { outcome: "app", stay: STAY.NONE };
				case "install":
				case "revert":
				case "rollback":
					if (!this.#swap(decision.action, decision.reason)) return { outcome: "loader", stay: (this.stay = STAY.FLASH_ERROR) };
					return { outcome: "reset", stay: STAY.NONE };
				case "discard":
					s.b = emptySlot();
					break;
				case "fail":
					s.a = { ...s.a, state: SLOT.FAILED };
					s.lastFallback = decision.reason;
					break;
			}
		}
		return { outcome: "loader", stay: (this.stay = STAY.FLASH_ERROR) };
	}

	/// The app confirms the image in slot A (SystemControl::confirmImage).
	confirm() {
		if (!this.record) return false;
		if (this.record.a.state === SLOT.CONFIRMED) return true;
		if (this.record.a.state !== SLOT.TRIAL) return false;
		this.record.a.state = SLOT.CONFIRMED;
		this.events.push("image confirmed");
		return true;
	}

	/// The loader status the app reports (7 bytes at the end of its information reply).
	status() {
		const s = this.record;
		if (!s) return Uint8Array.of(0, 0, 0, 0, 0, 0, 0);
		return Uint8Array.of(1, s.a.state === SLOT.TRIAL ? 1 : 0, s.a.mode === MODE.MANUAL ? 1 : 0, s.attempts, MAX_ATTEMPTS, s.b.state === SLOT.CONFIRMED ? 1 : 0, s.lastFallback);
	}

	/// The version in slot A's info block.
	appVersion() {
		return readImageInfo(this.slotA)?.version ?? "?";
	}

	#info() {
		const out = [];
		const put32 = (v) => out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
		const putText = (t, max) => {
			const b = ascii(t).subarray(0, max);
			out.push(b.length, ...b);
		};
		out.push(0x44, 0x4d, 0x4c, 0x44, 1);
		putText(this.model, 16);
		putText(this.version, 24);
		put32(SLOT_A_BASE);
		put32(SLOT_A_END - SLOT_A_BASE);
		put32(SLOT_B_BASE);
		put32(SLOT_B_BYTES);
		const s = this.record ?? { a: emptySlot(), b: emptySlot(), attempts: 0, lastFallback: 0 };
		for (const b of [false, true]) {
			const r = b ? s.b : s.a;
			out.push(r.state, r.mode);
			put32(r.length);
			put32(r.crc);
			const info = r.state !== SLOT.EMPTY ? readImageInfo(this.#slotBytes(b)) : null;
			putText(info && info.kind === KIND.APP ? info.version : "", INFO_VERSION_BYTES);
		}
		out.push(s.attempts, MAX_ATTEMPTS, s.lastFallback, 0, this.stay);
		return Uint8Array.from(out);
	}

	/// One request in loader mode (LoaderProtocol::handle). Returns { reply,
	/// restart } where restart is null or "none" / "rollback" (the request the
	/// restart carries).
	handle(req) {
		const op = req[1];
		const p = req.subarray(2);
		const reply = (status, payload = new Uint8Array(0)) => ({ reply: encodeReply(op, payload, status), restart: null });
		const s = this.record;
		const lengths = { 0x69: 2, 0x65: 6, 0x6b: 10, 0x63: 11, 0x62: 5 };
		if (op === 0x77 ? req.length < 8 || req.length !== 12 + le16(req, 6) || le16(req, 6) > 4096 : req.length !== lengths[op]) return reply(ST.BAD_REQUEST);
		if (op === 0x69) return reply(ST.OK, this.#info());
		if (op === 0x65) {
			const length = le32(p, 0);
			if (length > SLOT_B_BYTES) return reply(ST.OUT_OF_RANGE);
			if (s.b.state === SLOT.CONFIRMED && s.a.state !== SLOT.CONFIRMED) return reply(ST.REFUSED);
			s.b = emptySlot();
			const n = sectorsFor(length === 0 ? SLOT_B_BYTES : length) * SECTOR_BYTES;
			this.slotB.fill(0xff, 0, n);
			return reply(ST.OK);
		}
		if (op === 0x77) {
			const offset = le32(p, 0);
			const length = le16(p, 4);
			const data = p.subarray(6, 6 + length);
			const crc = le32(p, 6 + length);
			if (crc32(data) !== crc) return reply(ST.BAD_CRC);
			if (length === 0 || length % 4 || offset % 4 || offset > SLOT_B_BYTES || length > SLOT_B_BYTES - offset) return reply(ST.OUT_OF_RANGE);
			if (s.b.state !== SLOT.EMPTY) return reply(ST.REFUSED);
			for (let i = 0; i < length; i += 4) {
				const at = offset + i;
				const erased = this.slotB[at] === 0xff && this.slotB[at + 1] === 0xff && this.slotB[at + 2] === 0xff && this.slotB[at + 3] === 0xff;
				const zero = !data[i] && !data[i + 1] && !data[i + 2] && !data[i + 3];
				if (!erased && !zero) return reply(ST.FLASH_ERROR);
				this.slotB.set(data.subarray(i, i + 4), at);
			}
			return reply(crc32(this.slotB.subarray(offset, offset + length)) === crc ? ST.OK : ST.VERIFY_FAILED);
		}
		if (op === 0x6b) {
			const offset = le32(p, 0);
			const length = le32(p, 4);
			if (offset > SLOT_B_BYTES || length > SLOT_B_BYTES - offset) return reply(ST.OUT_OF_RANGE);
			const out = new Uint8Array(4);
			putLe32(out, 0, crc32(this.slotB.subarray(offset, offset + length)));
			return reply(ST.OK, out);
		}
		if (op === 0x63) {
			const length = le32(p, 0);
			const crc = le32(p, 4);
			const mode = p[8];
			if (mode > 1) return reply(ST.BAD_REQUEST);
			if (s.b.state !== SLOT.EMPTY) return reply(ST.REFUSED);
			const problem = slotProblem(this.slotB, length, crc);
			if (problem) return reply(ST.IMAGE_REJECTED, Uint8Array.of(problem));
			s.b = { state: SLOT.COMMITTED, mode, length, crc };
			this.events.push(`committed ${length} bytes, ${mode ? "manual" : "automatic"} confirmation`);
			return reply(ST.OK);
		}
		if (op === 0x62) {
			const mode = p[0];
			if (mode > 1) return reply(ST.BAD_REQUEST); // the test swap cut is not simulated
			return { reply: encodeReply(op, new Uint8Array(0), ST.OK), restart: mode === 1 ? "rollback" : "none" };
		}
		return reply(ST.BAD_REQUEST);
	}
}

/// A synthetic "factory firmware" set with its own factory table and program
/// hash, for the combiner's options: { cdd, spi, cdi, program, factories, programSha256 }.
export async function makeSimFactory({ size = 0x80000, offset = 0x7a002, seed = 11 } = {}) {
	const cdd = makeSimImage({ size, slotAt: null, seed });
	const program = pseudoRandom(SLOT_CAPACITY, seed + 1);
	cdd.set(program, offset);
	const spi = new Uint8Array(51);
	spi[0] = 0x20;
	spi[4] = 1;
	putLe32(spi, 6, cdd.length);
	spi.set(ascii("D878UV2"), 14);
	const cdi = new Uint8Array(278);
	cdi.set(ascii("SIMULATED.CDD"), 0);
	putLe32(cdi, 256, IMAGE_LOAD_ADDRESS);
	putLe32(cdi, 260, cdd.length);
	putLe32(cdi, 264, 0);
	const factories = [{ name: "Simulated D878UVII V9.99", sha256: await sha256(cdd), offset }];
	return { cdd, spi, cdi, program, factories, programSha256: await sha256(program) };
}

/// The simulated factory set packed like AnyTone's release zip, decoys included.
export function makeSimFactoryZip(sim) {
	return writeZip([
		{ name: "A READ FIRST - Update Instructions/readme.txt", data: "Simulated release for the practice mode.\n" },
		{ name: "APRS+BT FW V2.00/V2.00(H)/BHT_BOARD_H_V2.00_SIM.CDD", data: pseudoRandom(4096, 3) },
		{ name: "D878UV_ICONV1.23/D878_ICON_SIM.CDD", data: pseudoRandom(4096, 4) },
		{ name: "D878UVII_V9.99 FW/D878UVII_V9.99_SIM.CDD", data: sim.cdd },
		{ name: "D878UVII_V9.99 FW/D878UVII_V9.99_SIM.CDI", data: sim.cdi },
		{ name: "D878UVII_V9.99 FW/D878UVII_V9.99_SIM.spi", data: sim.spi },
	]);
}

const SYSTEM_BASE = 0x02f00000;
const SYSTEM_BYTES = 0xe0000;

/// The simulated radio's system area: radio info, calibration with valid copy markers.
function makeSystemArea(serial) {
	const area = new Uint8Array(SYSTEM_BYTES).fill(0xff);
	const info = 0x02fa0000 - SYSTEM_BASE;
	area.fill(0, info, info + 0x800);
	area.set(ascii("D878UV2"), info + 0x10);
	area.set(ascii(serial), info + 0x30);
	const cal = 0x02f60000 - SYSTEM_BASE;
	area.set(pseudoRandom(0x620, 99), cal);
	area[cal + 0x14] = 0x77; // 'w'
	area[cal + 0x15] = 0x77;
	area[cal + 0x108] = 0x66; // 'f'
	area.set([0xff, 0xff, 0xff, 0xff, 0x55, 0x55, 0xaa, 0xaa], 0x02f80000 - 8 - SYSTEM_BASE);
	return area;
}

/// The simulated radio. state: "normal" (switched on, running its firmware),
/// "update" (boot loader), "loader" (DeltaMM's loader mode), "restarting" or
/// "off". firmware: "factory", "dmm" (DeltaMM without the loader) or "loader"
/// (DeltaMM with its loader, played by @p loader, a SimLoader). Faults for
/// trying the error paths: refuseFrame / silentFrame (0-based frame index),
/// model (what the radio reports), bootModel (what the boot loader reports,
/// when different), cutAfterWrites (loader mode: the cable is pulled at that
/// write request, once; the write itself lands), busy (the app refuses to
/// restart into the loader, as while transmitting).
export class SimRadio {
	state = "normal";
	firmware = "factory";
	dmmVersion = "";
	loader = null;
	model = "D878UV2";
	bootModel = null;
	firmwareVersion = "V400";
	refuseFrame = -1;
	silentFrame = -1;
	cutAfterWrites = -1;
	busy = false;
	/// How long a restart takes (ms); 0: at once.
	restartMs = 0;
	/// How long a trial image with automatic confirmation runs before it confirms itself.
	confirmAfterMs = 60000;
	/// Yield to the event loop every this many requests (0: never), so a page stays responsive.
	yieldEvery = 0;
	frames = 0;
	badChecksums = 0;
	started = false;
	finished = false;
	programMode = false;
	readRequests = 0;
	loaderWrites = 0;
	/// What the radio did, in words (restarts, loader decisions), for the tests and the practice log.
	events = [];
	/// What the boot loader wrote, from IMAGE_LOAD_ADDRESS on; 0xFF where nothing was written.
	flash = new Uint8Array(IMAGE_MAX_BYTES).fill(0xff);
	highest = 0;
	#requests = 0;
	#codeplug = null;
	#generation = 0;
	#links = new Set();
	#restartTimer = null;

	/// options.codeplug: a CodeplugImage the radio holds (default: the
	/// practice codeplug, made on first use). Unheld rows read as 0xFF.
	constructor({ codeplug = null, ...options } = {}) {
		Object.assign(this, options);
		this.#codeplug = codeplug;
		this.system = makeSystemArea(options.serial ?? "SIM0000000000001");
		if (this.firmware === "loader" && !this.loader) throw new Error("firmware \"loader\" needs a SimLoader");
		if (this.firmware === "loader" && this.state === "normal") this.#start({ powerOn: true });
	}

	/// A radio running DeltaMM with its loader, @p app adopted in slot A as after the first install.
	static withLoader(app, options = {}) {
		return new SimRadio({ ...options, firmware: "loader", loader: new SimLoader({ app }) });
	}

	get codeplug() {
		return (this.#codeplug ??= sampleImage());
	}

	/// A Link to this radio, as SerialLink.open would give for a real one. It
	/// is lost when the radio restarts (its USB port goes away).
	link() {
		const link = new FakeLink((bytes, l) => this.#respond(bytes, l));
		this.#links.add(link);
		return link;
	}

	/// The version of the DeltaMM the radio runs, or null.
	get runningVersion() {
		if (this.state !== "normal" || this.firmware === "factory") return null;
		return this.firmware === "loader" ? this.loader.appVersion() : this.dmmVersion;
	}

	/// Switches the radio off and on in @p state ("normal", "update", or
	/// "loader": DeltaMM's force key PTT + PF1 held).
	powerOn(state) {
		this.#lose();
		this.started = this.finished = this.programMode = false;
		if (this.firmware === "loader" && (state === "normal" || state === "loader")) this.#start({ powerOn: true, forceKey: state === "loader" });
		else this.state = state === "loader" ? "normal" : state;
	}

	/// The bytes written, up to the highest frame.
	written() {
		return this.flash.subarray(0, this.highest);
	}

	#say(text) {
		this.events.push(text);
		this.onEvent?.(text);
	}

	// The USB port goes away: every open link is lost.
	#lose() {
		this.#generation++;
		clearTimeout(this.#restartTimer);
		for (const link of this.#links) link.lose();
		this.#links.clear();
	}

	/// A software restart (the hand-over block carries @p request: "none", "stay", "rollback").
	restart(request = "none") {
		this.#lose();
		this.state = "restarting";
		this.#say(`restart${request === "none" ? "" : ` (${request})`}`);
		if (this.restartMs > 0) {
			this.#restartTimer = setTimeout(() => this.#start({ request }), this.restartMs);
			this.#restartTimer.unref?.();
		} else {
			this.#start({ request });
		}
	}

	// A start: the loader decides (firmware "loader"), or the firmware simply runs.
	#start({ request = "none", powerOn = false, forceKey = false } = {}) {
		if (this.firmware !== "loader") {
			this.state = "normal";
			return;
		}
		let input = { request: powerOn ? "none" : request, forceKey };
		for (let restarts = 0; restarts < 50; restarts++) {
			const before = this.loader.events.length;
			const r = this.loader.boot(input);
			for (const e of this.loader.events.slice(before)) this.#say(`loader: ${e}`);
			input = {};
			if (r.outcome === "reset") continue;
			if (r.outcome === "loader") {
				this.state = "loader";
				return;
			}
			const version = this.loader.appVersion();
			if (version.includes("crash")) {
				this.#say(`app ${version} crashes`);
				continue;
			}
			this.state = "normal";
			this.#say(`app ${version} running`);
			const status = this.loader.status();
			if (status[1] && !status[2]) {
				const generation = this.#generation;
				const timer = setTimeout(() => {
					if (generation === this.#generation && this.state === "normal" && this.loader.confirm()) this.#say("app confirmed itself");
				}, this.confirmAfterMs);
				timer.unref?.();
			}
			return;
		}
		this.state = "off";
		this.#say("too many restarts");
	}

	async #respond(bytes, link) {
		if (this.yieldEvery && ++this.#requests % this.yieldEvery === 0) await sleep(0);
		if (link.closed) return;
		if (this.state === "update") this.#bootLoader(bytes, link);
		else if (this.state === "loader") this.#loaderMode(bytes, link);
		else if (this.state === "normal" && this.firmware !== "factory" && bytes[0] === START) this.#app(bytes, link);
		else if (this.state === "normal") this.#programming(bytes, link);
	}

	// DeltaMM's data protocol (services/data_link.cpp): information, restart into the loader, confirm.
	#app(data, link) {
		const op = data[1];
		const reply = (status, payload = new Uint8Array(0)) => link.feed(encodeReply(op, payload, status));
		const loader = this.firmware === "loader" ? this.loader : null;
		if (op === 0x69 && data.length === 2) {
			const version = ascii(this.runningVersion ?? "").subarray(0, 32);
			const payload = new Uint8Array(10 + version.length + 7);
			payload[0] = 1;
			payload[1] = 0x2c;
			payload[2] = 0x24;
			putLe32(payload, 3, 128 * 1024 * 1024);
			putLe16(payload, 7, 0);
			payload[9] = version.length;
			payload.set(version, 10);
			if (loader) payload.set(loader.status(), 10 + version.length);
			reply(0, payload);
		} else if (op === 0x42 && data.length === 3) {
			const which = data[2];
			const known = which === 1 || which === 2;
			const available = !!loader?.record && !this.busy;
			reply(!known ? 0xfe : available ? 0 : 6);
			if (known && available) {
				this.#say(which === 1 ? "app: restart into the loader" : "app: restart into the loader to roll back");
				this.restart(which === 1 ? "stay" : "rollback");
			}
		} else if (op === 0x4b && data.length === 2) {
			reply(loader?.confirm() ? 0 : 6);
		} else {
			reply(0xfe);
		}
	}

	// DeltaMM's loader mode: its PC protocol.
	#loaderMode(data, link) {
		if (data[0] !== START || data.length < 2) return;
		if (data[1] === 0x77 && ++this.loaderWrites === this.cutAfterWrites) {
			this.loader.handle(data); // the write lands, its reply does not
			this.#say("practice: the USB cable is pulled during the upload");
			this.#lose();
			return;
		}
		const { reply, restart } = this.loader.handle(data);
		link.feed(reply);
		if (restart) this.restart(restart);
	}

	// What the radio runs after an update-mode install: a first-install image
	// installs the loader, which adopts the app at its first start.
	#installed() {
		const written = this.written();
		const info = readImageInfo(written);
		if (isLoaderInstallImage(written)) {
			this.firmware = "loader";
			this.loader = new SimLoader({ app: installImageApp(written) });
		} else if (info?.kind === KIND.APP || findSlot(written).state !== "missing") {
			this.firmware = "dmm";
			this.dmmVersion = info?.version || "(own build)";
			this.loader = null;
		} else {
			this.firmware = "factory";
			this.loader = null;
		}
		this.#say(`update mode: installed ${this.firmware === "loader" ? "DeltaMM with its loader" : this.firmware === "dmm" ? "DeltaMM" : "the factory firmware"}`);
		this.restart();
	}

	#bootLoader(data, link) {
		if (equal(data, ascii("UPDATE"))) {
			this.started = true;
			link.feed([0x06]);
		} else if (data.length === 1 && data[0] === 0x02 && this.started) {
			const reply = new Uint8Array(16);
			reply[0] = 0x49;
			reply.set(ascii(this.bootModel ?? this.model).subarray(0, 8), 1);
			reply.set(ascii("V100"), 9);
			reply[15] = 0x06;
			link.feed(reply);
		} else if (data.length === 40 && data[0] === 0x01 && this.started) {
			const index = this.frames++;
			let sum = 0;
			for (let i = 1; i < 37; i++) sum = (sum + data[i]) & 0xffff;
			if (sum !== le16(data, 37) || data[39] !== 0x06) {
				this.badChecksums++;
				link.feed([0x15]);
				return;
			}
			if (index === this.silentFrame) return;
			if (index === this.refuseFrame) {
				link.feed([0x15]);
				return;
			}
			const offset = le32(data, 1) - IMAGE_LOAD_ADDRESS;
			if (offset < 0 || offset + 32 > this.flash.length) {
				link.feed([0x15]);
				return;
			}
			this.flash.set(data.subarray(5, 37), offset);
			this.highest = Math.max(this.highest, offset + 32);
			link.feed([0x06]);
		} else if (data.length === 1 && data[0] === 0x18 && this.started) {
			this.finished = true;
			link.feed([0x06]);
			this.#installed();
		}
	}

	#programming(data, link) {
		if (equal(data, ascii("PROGRAM"))) {
			this.programMode = true;
			link.feed(ascii("QX\x06"));
		} else if (!this.programMode) {
			// Outside programming mode the radio ignores everything else (including "UPDATE").
		} else if (data.length === 1 && data[0] === 0x02) {
			const reply = new Uint8Array(16);
			reply[0] = 0x49;
			reply.set(ascii(this.model).subarray(0, 7), 1);
			reply[8] = 0x03;
			reply.set(ascii(this.firmwareVersion), 9);
			reply[15] = 0x06;
			link.feed(reply);
		} else if (data.length === 6 && data[0] === 0x52) {
			this.readRequests++;
			const address = ((data[1] << 24) | (data[2] << 16) | (data[3] << 8) | data[4]) >>> 0;
			const length = data[5];
			const reply = new Uint8Array(length + 8);
			reply[0] = 0x57;
			reply.set(data.subarray(1, 6), 1);
			const at = address - SYSTEM_BASE;
			if (at >= 0 && at + length <= SYSTEM_BYTES) reply.set(this.system.subarray(at, at + length), 6);
			else {
				for (let i = 0; i < length; i++) {
					const row = this.codeplug.rows.get((address + i) - ((address + i) % 16));
					reply[6 + i] = row ? row[(address + i) % 16] : 0xff;
				}
			}
			let sum = 0;
			for (let i = 1; i < 6 + length; i++) sum = (sum + reply[i]) & 0xff;
			reply[6 + length] = sum;
			reply[7 + length] = 0x06;
			link.feed(reply);
		} else if (equal(data, ascii("END"))) {
			this.programMode = false;
			link.feed([0x06]);
		}
	}
}
