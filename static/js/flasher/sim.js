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

import { ascii, crc32, equal, le16, le32, putLe32, sha256, sleep } from "../bytes.js";
import { FakeLink } from "../serial.js";
import { IMAGE_LOAD_ADDRESS, IMAGE_MAX_BYTES, SLOT_BYTES, SLOT_CAPACITY, SLOT_HEADER_BYTES, SLOT_MAGIC, SLOT_VERSION } from "./combiner.js";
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

/// The simulated radio. state: "normal" (switched on, factory firmware), "update"
/// (boot loader) or "off". Faults for trying the error paths: refuseFrame /
/// silentFrame (0-based frame index), model (what the radio reports), bootModel
/// (what the boot loader reports, when different).
export class SimRadio {
	state = "normal";
	model = "D878UV2";
	bootModel = null;
	firmwareVersion = "V400";
	refuseFrame = -1;
	silentFrame = -1;
	/// Yield to the event loop every this many requests (0: never), so a page stays responsive.
	yieldEvery = 0;
	frames = 0;
	badChecksums = 0;
	started = false;
	finished = false;
	programMode = false;
	readRequests = 0;
	/// What the boot loader wrote, from IMAGE_LOAD_ADDRESS on; 0xFF where nothing was written.
	flash = new Uint8Array(IMAGE_MAX_BYTES).fill(0xff);
	highest = 0;
	#requests = 0;
	#codeplug = null;

	/// options.codeplug: a CodeplugImage the radio holds (default: the
	/// practice codeplug, made on first use). Unheld rows read as 0xFF.
	constructor({ codeplug = null, ...options } = {}) {
		Object.assign(this, options);
		this.#codeplug = codeplug;
		this.system = makeSystemArea(options.serial ?? "SIM0000000000001");
	}

	get codeplug() {
		return (this.#codeplug ??= sampleImage());
	}

	/// A Link to this radio, as SerialLink.open would give for a real one.
	link() {
		return new FakeLink((bytes, link) => this.#respond(bytes, link));
	}

	/// Switches the radio off and on in @p state ("normal" or "update").
	powerOn(state) {
		this.state = state;
		this.started = this.finished = this.programMode = false;
	}

	/// The bytes written, up to the highest frame.
	written() {
		return this.flash.subarray(0, this.highest);
	}

	async #respond(bytes, link) {
		if (this.yieldEvery && ++this.#requests % this.yieldEvery === 0) await sleep(0);
		if (this.state === "update") this.#bootLoader(bytes, link);
		else if (this.state === "normal") this.#programming(bytes, link);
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
