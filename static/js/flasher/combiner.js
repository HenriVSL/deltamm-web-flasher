// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// The firmware combiner: recognises the visitor's AnyTone factory firmware
// file, cuts the SCT3258 baseband boot program out of it, and puts it into the
// empty boot slot of a DeltaMM image (docs/boot-slot.md). Also the image checks
// the flasher runs before it sends anything (a port of DeltaMM's
// tools/dmm_radio/update_files.cpp). Pure functions over Uint8Array, no DOM;
// runs in browsers and in Node (tests, tools/import_firmware.mjs).

import { ascii, crc32, findAll, le32, putLe32, sha256, hexAddress } from "../bytes.js";
import { openZip, looksLikeZip } from "./zip.js";

/// Where the firmware image starts in MCU flash, and where the radio data above it begins.
export const IMAGE_LOAD_ADDRESS = 0x08004000;
export const IMAGE_LIMIT_ADDRESS = 0x080f5800;
export const IMAGE_MAX_BYTES = IMAGE_LIMIT_ADDRESS - IMAGE_LOAD_ADDRESS;

// The image info block DeltaMM images carry after the vector table ("DMMI", kind, base, end, version).
const INFO_AT = 0x150;
const INFO_MAGIC = 0x494d4d44;

/// The slot (docs/boot-slot.md, format version 1).
export const SLOT_MAGIC = ascii("DMM-SCT3258-BOOT");
export const SLOT_VERSION = 1;
export const SLOT_CAPACITY = 2048;
export const SLOT_HEADER_BYTES = 32;
export const SLOT_BYTES = SLOT_HEADER_BYTES + SLOT_CAPACITY;

/// SHA-256 of the 2048-byte boot program.
export const PROGRAM_SHA256 = "743515b9f7cd90737c1fff29b652b7558bc5a56487ec38df4fdea8877e7a619a";

/// AnyTone factory firmware files the program can be cut from: SHA-256 of the .CDD, offset of the program in it.
export const FACTORY_FILES = [
	{ name: "D878UVII V3.06", sha256: "0973126fc33fda1d734dbc064852648710de52f44c2bc7df07bc9fd4272cfef8", offset: 0xdbad2 },
	{ name: "D878UVII V3.08N", sha256: "97d1d8428f3865f7db2612ee144a65a9d42db562c563363e5d69423d1e37b536", offset: 0xdbb42 },
	{ name: "D878UVII V4.00", sha256: "8f840cfcfc1bb9acab65429ced211481eeb80079725ec46cf225afce071afeeb", offset: 0xd9cc6, zip: "D878UVII PLUS V4.00 official release 250815.zip", cdd: "D878UVII_V4.00 FW/D878UVII_V4.00_20250725.CDD" },
];

/// The factory-table entry for @p cdd, or null when it is not a known file.
export async function identifyFactory(cdd, { factories = FACTORY_FILES } = {}) {
	const sum = await sha256(cdd);
	return factories.find((f) => f.sha256 === sum) ?? null;
}

/// Cuts the boot program out of a factory .CDD. Resolves with
/// { program, factory }; throws when the file is unknown or the bytes at the
/// offset are not the expected program.
export async function extractBootProgram(cdd, { factories = FACTORY_FILES, programSha256 = PROGRAM_SHA256 } = {}) {
	const factory = await identifyFactory(cdd, { factories });
	if (!factory) {
		throw new Error(
			"this .CDD file is not one of the known AnyTone D878UVII firmware files (" +
				factories.map((f) => f.name).join(", ") +
				")",
		);
	}
	if (factory.offset + SLOT_CAPACITY > cdd.length) throw new Error(`${factory.name}: the file is too short`);
	const program = cdd.slice(factory.offset, factory.offset + SLOT_CAPACITY);
	if ((await sha256(program)) !== programSha256) {
		throw new Error(`${factory.name}: the bytes at the expected offset are not the baseband boot program`);
	}
	return { program, factory };
}

/// Looks for the slot in @p image. Returns { state, offset, count, ... } where
/// state is one of:
///   "empty"    one valid slot, no program in it (what published images have)
///   "filled"   one valid slot holding a program whose CRC matches
///   "missing"  no slot (an older build, or not a DeltaMM image)
///   "several"  the magic occurs more than once
///   "invalid"  one slot, but unaligned, a wrong version or capacity, or contents
///              that are neither empty nor a complete program
/// and message says it in words.
export function findSlot(image) {
	const hits = findAll(image, SLOT_MAGIC);
	if (hits.length === 0) return { state: "missing", count: 0, offset: -1, message: "the image has no boot slot" };
	if (hits.length > 1) {
		return { state: "several", count: hits.length, offset: -1, message: `the boot slot marker occurs ${hits.length} times in the image` };
	}
	const offset = hits[0];
	const bad = (message) => ({ state: "invalid", count: 1, offset, message });
	if (offset % 4 !== 0) return bad(`the boot slot at offset ${offset} is not 4-byte aligned`);
	if (offset + SLOT_BYTES > image.length) return bad("the boot slot runs past the end of the image");
	const version = le32(image, offset + 16);
	const capacity = le32(image, offset + 20);
	const length = le32(image, offset + 24);
	const crc = le32(image, offset + 28);
	if (version !== SLOT_VERSION) return bad(`the boot slot has format version ${version}, this page knows version ${SLOT_VERSION}`);
	if (capacity !== SLOT_CAPACITY) return bad(`the boot slot holds ${capacity} bytes, not ${SLOT_CAPACITY}`);
	const data = image.subarray(offset + SLOT_HEADER_BYTES, offset + SLOT_BYTES);
	const info = { count: 1, offset, version, capacity, length, crc };
	if (length === 0 && crc === 0 && data.every((x) => x === 0)) {
		return { ...info, state: "empty", message: "the boot slot is empty" };
	}
	if (length === SLOT_CAPACITY && crc32(data) === crc) {
		return { ...info, state: "filled", message: "the boot slot already holds a boot program" };
	}
	return { ...info, state: "invalid", message: "the boot slot is damaged (neither empty nor a complete program)" };
}

export const slotState = (image) => findSlot(image).state;

/// A copy of @p image with @p program in its empty slot (length and CRC-32
/// set). Throws unless the image has exactly one valid, empty slot.
export function fillSlot(image, program) {
	if (!(program instanceof Uint8Array) || program.length !== SLOT_CAPACITY) {
		throw new Error(`the boot program must be ${SLOT_CAPACITY} bytes`);
	}
	const slot = findSlot(image);
	if (slot.state !== "empty") throw new Error(`cannot fill the boot slot: ${slot.message}`);
	const out = image.slice();
	out.set(program, slot.offset + SLOT_HEADER_BYTES);
	putLe32(out, slot.offset + 24, SLOT_CAPACITY);
	putLe32(out, slot.offset + 28, crc32(program));
	return out;
}

/// Checks that @p image looks like a firmware image loading at
/// IMAGE_LOAD_ADDRESS: a stack pointer in RAM, a reset handler inside the image,
/// and a size below the radio data. Returns null when it does, else the reason.
export function checkImage(image) {
	if (image.length < 8) return "the image is empty";
	if (image.length > IMAGE_MAX_BYTES) return `the image is ${image.length} bytes, more than fits below the radio data`;
	const stack = le32(image, 0);
	const reset = le32(image, 4);
	if (stack < 0x20000000 || stack > 0x20018000 || (stack & 7) !== 0) {
		return `the image's initial stack pointer ${hexAddress(stack)} is not in RAM`;
	}
	// An image with an info block (docs: DeltaMM's docs/loader.md) names the
	// address it is linked for: an image for the loader's slot must not go here.
	if (image.length >= INFO_AT + 16 && le32(image, INFO_AT) === INFO_MAGIC && le32(image, INFO_AT + 8) !== IMAGE_LOAD_ADDRESS) {
		return `the image is linked for ${hexAddress(le32(image, INFO_AT + 8))}, not 0x08004000 (an image for DeltaMM's loader slot: use the update over USB)`;
	}
	const end = IMAGE_LOAD_ADDRESS + image.length;
	const target = (reset & ~1) >>> 0;
	if ((reset & 1) === 0 || target < IMAGE_LOAD_ADDRESS || target >= end) {
		return `the image's reset handler ${hexAddress(reset)} is not inside the image`;
	}
	return null;
}

// .spi: byte 0 = 0x20, byte 4 = section count, bytes 6..9 = image length, model text at 14.
// .CDI: a 256-byte file name, then the load address, the byte count and the offset in the image.
const SPI_LENGTH_AT = 6;
const SPI_MODEL_AT = 14;
const CDI_ADDRESS_AT = 256;
const CDI_LENGTH_AT = 260;
const CDI_OFFSET_AT = 264;

/// Checks that { image, spi, cdi } is a D878UVII firmware set loading at
/// IMAGE_LOAD_ADDRESS. Returns null when it is, else the reason.
export function checkStockFiles({ image, spi, cdi }) {
	if (!spi || !cdi || spi.length < SPI_MODEL_AT + 7 || cdi.length < CDI_OFFSET_AT + 4) return "the .spi or .CDI file is missing or too short";
	if (spi[0] !== 0x20 || spi[4] !== 1) return "the .spi header is not a single-section firmware header";
	if (String.fromCharCode(...spi.subarray(SPI_MODEL_AT, SPI_MODEL_AT + 7)) !== "D878UV2") return "the .spi file is not for the D878UVII";
	if (le32(spi, SPI_LENGTH_AT) !== image.length || le32(cdi, CDI_LENGTH_AT) !== image.length) {
		return "the .spi and .CDI lengths do not match the .CDD file";
	}
	if (le32(cdi, CDI_ADDRESS_AT) !== IMAGE_LOAD_ADDRESS || le32(cdi, CDI_OFFSET_AT) !== 0) {
		return "the .CDI file does not load the image at 0x08004000";
	}
	return null;
}

/// The factory .spi and .CDI with their length fields set to @p image's
/// length, for `dmm-radio flash`. @p stock must have passed checkStockFiles.
export function makeUpdateFiles(stock, image) {
	const spi = stock.spi.slice();
	const cdi = stock.cdi.slice();
	putLe32(spi, SPI_LENGTH_AT, image.length);
	putLe32(cdi, CDI_LENGTH_AT, image.length);
	return { image, spi, cdi };
}

const baseName = (path) => path.slice(path.lastIndexOf("/") + 1);
const stem = (path) => path.replace(/\.[^./]*$/, "");
const ignoredCdd = (name) => /BHT_BOARD|ICON/i.test(baseName(name));

function pickCdd(names) {
	let candidates = names.filter((n) => /\.cdd$/i.test(n) && !ignoredCdd(n) && !n.startsWith("__MACOSX/"));
	if (candidates.length > 1) {
		const d878 = candidates.filter((n) => /^D878UV/i.test(baseName(n)));
		if (d878.length) candidates = d878;
	}
	if (candidates.length === 0) throw new Error("no D878UVII firmware (.CDD) file found");
	if (candidates.length > 1) {
		throw new Error(`several firmware files found (${candidates.map(baseName).join(", ")}); choose the D878UVII .CDD file itself`);
	}
	return candidates[0];
}

const sibling = (names, cdd, ext) => names.find((n) => n.toLowerCase() === (stem(cdd) + ext).toLowerCase()) ?? null;

async function blobBytes(file) {
	if (file instanceof Uint8Array) return file;
	return new Uint8Array(await file.arrayBuffer());
}

/// Finds the D878UVII factory firmware in what the visitor picked: the AnyTone
/// release .zip, or the .CDD (optionally with its .spi and .CDI). @p files is a
/// File/Blob with a name, or a list of them. Ignores the BHT_BOARD (APRS/BT
/// board) and ICON .CDD files. Resolves with { name, cdd, spi, cdi } (spi and
/// cdi are null when not found).
export async function findFactoryCdd(files) {
	const list = Array.isArray(files) || (typeof FileList !== "undefined" && files instanceof FileList) ? [...files] : [files];
	if (list.length === 0) throw new Error("no file chosen");

	const zips = [];
	for (const f of list) {
		const head = f instanceof Uint8Array ? f.subarray(0, 4) : new Uint8Array(await f.slice(0, 4).arrayBuffer());
		if (looksLikeZip(head)) zips.push(f);
	}
	if (zips.length > 1) throw new Error("choose only one .zip file");
	if (zips.length === 1) {
		if (list.length > 1) throw new Error("choose either the AnyTone .zip file or the .CDD file, not both");
		const zip = await openZip(zips[0]);
		const entries = zip.entries.filter((e) => !e.directory);
		const names = entries.map((e) => e.name);
		const cddName = pickCdd(names);
		const get = async (name) => (name ? zip.read(entries.find((e) => e.name === name)) : null);
		return {
			name: baseName(cddName),
			cdd: await get(cddName),
			spi: await get(sibling(names, cddName, ".spi")),
			cdi: await get(sibling(names, cddName, ".cdi")),
		};
	}

	const names = list.map((f) => f.name ?? "");
	const cddName = pickCdd(names);
	const byName = (n) => (n === null ? null : list[names.indexOf(n)]);
	const spi = byName(sibling(names, cddName, ".spi"));
	const cdi = byName(sibling(names, cddName, ".cdi"));
	return {
		name: baseName(cddName),
		cdd: await blobBytes(byName(cddName)),
		spi: spi ? await blobBytes(spi) : null,
		cdi: cdi ? await blobBytes(cdi) : null,
	};
}
