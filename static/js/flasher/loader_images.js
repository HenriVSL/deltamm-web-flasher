// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// The images of a radio with DeltaMM's loader: the flash layout, the image
// info block every DeltaMM image carries after its vector table, the checks of
// app slot images, the loader and its stub, and the first-install image the
// radio's update mode writes from 0x08004000. A port of DeltaMM's
// tools/dmm_radio/loader_images.cpp and services/src/boot_image.cpp (layout in
// services/include/dmm/services/d878uv2_boot_layout.h, docs/loader.md).
// Pure functions over Uint8Array, no DOM.
//
// Flash layout (docs/loader.md):
//   0x08000000..0x08004000  the radio's boot loader (never written)
//   0x08004000..0x08005000  stub (update mode only)
//   0x08005000..0x08078000  slot A, the run slot (images are linked for it)
//   0x08078000..0x080EA000  slot B, the spare slot (downloads)
//   0x080EA000..0x080EC000  boot record
//   0x080EC000..0x080ED000  reserved
//   0x080ED000..0x080F5000  loader (update mode only), its CRC-32 right after it
//   0x080F5800..            radio data (never written)
//
// Image info block, 40 bytes at offset 0x150 (after the 84-entry vector table):
//   magic "DMMI", kind:u32 (1 app, 2 loader, 3 stub), base:u32 (linked for),
//   end:u32 (first address after the image), version (24 bytes, NUL-padded).

import { crc32, le32, putLe32 } from "../bytes.js";

export const STUB_BASE = 0x08004000;
export const STUB_END = 0x08005000;
export const SLOT_A_BASE = 0x08005000;
export const SLOT_A_END = 0x08078000;
export const SLOT_B_BASE = 0x08078000;
export const SLOT_B_END = 0x080ea000;
export const RECORD_BASE = 0x080ea000;
export const RECORD_END = 0x080ec000;
export const LOADER_BASE = 0x080ed000;
export const LOADER_END = 0x080f5000;
export const RAM_BASE = 0x20000000;
export const RAM_END = 0x20017000;
export const SECTOR_BYTES = 4096;

/// The largest app image: slot B's size (slot A has one sector more, for the swap).
export const SLOT_CAPACITY = SLOT_B_END - SLOT_B_BASE;
/// The first-install image covers stub, slot A, slot B, the record and the loader.
export const INSTALL_IMAGE_BYTES = LOADER_END - STUB_BASE;

export const INFO_OFFSET = 84 * 4;
export const INFO_MAGIC = 0x494d4d44; // "DMMI" in memory order
export const INFO_VERSION_BYTES = 24;
export const INFO_BYTES = 16 + INFO_VERSION_BYTES;
export const KIND = { APP: 1, LOADER: 2, STUB: 3 };

const hex8 = (v) => (v >>> 0).toString(16).padStart(8, "0");

/// The info block of @p image, or null when it has none: { kind, base, end, version }.
export function readImageInfo(image) {
	if (!image || image.length < INFO_OFFSET + INFO_BYTES || le32(image, INFO_OFFSET) !== INFO_MAGIC) return null;
	const raw = image.subarray(INFO_OFFSET + 16, INFO_OFFSET + 16 + INFO_VERSION_BYTES - 1); // the last byte is always NUL
	let end = raw.indexOf(0);
	if (end < 0) end = raw.length;
	return {
		kind: le32(image, INFO_OFFSET + 4),
		base: le32(image, INFO_OFFSET + 8),
		end: le32(image, INFO_OFFSET + 12),
		version: String.fromCharCode(...raw.subarray(0, end)),
	};
}

// Stack pointer in RAM and reset handler inside [base + vector table, base + length).
function checkVectors(image, base) {
	const stack = le32(image, 0);
	const entry = le32(image, 4);
	if (stack <= RAM_BASE || stack > RAM_END || stack % 4 !== 0) return `the initial stack pointer 0x${hex8(stack)} is not in RAM`;
	const target = (entry & ~1) >>> 0;
	if ((entry & 1) === 0 || target < base + INFO_OFFSET || target >= base + image.length) {
		return `the reset handler 0x${hex8(entry)} is not inside the image`;
	}
	return null;
}

function checkKind(image, kind, base, limit, what) {
	const info = readImageInfo(image);
	if (!info) return `no image info block: not a DeltaMM ${what} image`;
	if (info.kind !== kind) return `the image info block names another kind of image than a ${what}`;
	if (info.base !== base) return `the ${what} is linked for 0x${hex8(info.base)}, not 0x${hex8(base)}`;
	if (((info.end - info.base) >>> 0) !== image.length) return `the file is ${image.length} bytes, its info block says ${(info.end - info.base) >>> 0}`;
	if (image.length > limit) return `the ${what} is ${image.length} bytes, more than its ${limit}`;
	if (image.length % 4 !== 0) return `the ${what}'s length is not a multiple of 4`;
	return checkVectors(image, base);
}

/// An app image for the loader's slot (deltamm_loader_slot.bin): linked for
/// slot A, its length as its info block says, at most slot B's size. Null, or why not.
export function checkSlotImage(image) {
	const info = readImageInfo(image);
	if (info && info.kind === KIND.APP && info.base === STUB_BASE) {
		return "this is a plain image for 0x08004000, not one for the loader's slot (a DMM_LOADER build's deltamm_loader_slot.bin)";
	}
	return checkKind(image, KIND.APP, SLOT_A_BASE, SLOT_CAPACITY, "slot image");
}

/// The loader as built (dmm_loader.bin); 4 bytes stay free for its CRC-32. Null, or why not.
export function checkLoaderImage(loader) {
	return checkKind(loader, KIND.LOADER, LOADER_BASE, LOADER_END - LOADER_BASE - 4, "loader");
}

/// The stub as built (dmm_stub.bin). Null, or why not.
export function checkStubImage(stub) {
	return checkKind(stub, KIND.STUB, STUB_BASE, STUB_END - STUB_BASE, "stub");
}

/// What @p image is by its info block: "slot" (an app for the loader's slot),
/// "plain" (an app for 0x08004000), "stub", "loader", "install" (a first-install
/// image: it starts with the stub), "unknown" (an info block of another kind)
/// or "none" (no info block: an older DeltaMM build, or not DeltaMM).
export function imageKind(image) {
	const info = readImageInfo(image);
	if (!info) return "none";
	if (info.kind === KIND.APP) return info.base === SLOT_A_BASE ? "slot" : info.base === STUB_BASE ? "plain" : "unknown";
	if (info.kind === KIND.LOADER) return "loader";
	if (info.kind === KIND.STUB) return image.length > STUB_END - STUB_BASE ? "install" : "stub";
	return "unknown";
}

/// The image for the radio's update mode that installs the loader: the stub
/// padded to its 4 KB, the app padded to the end of slot A, erased bytes over
/// slot B, the record and the reserved sector, then the loader with its CRC-32
/// appended, padded to its end. Exactly what `dmm-radio prepare --loader`
/// writes as the .CDD. Throws unless every part passes its check.
export function makeLoaderInstallImage(stub, app, loader) {
	for (const problem of [checkStubImage(stub), checkSlotImage(app), checkLoaderImage(loader)]) {
		if (problem) throw new Error(problem);
	}
	const image = new Uint8Array(INSTALL_IMAGE_BYTES).fill(0xff);
	image.set(stub, 0);
	image.set(app, SLOT_A_BASE - STUB_BASE);
	const loaderAt = LOADER_BASE - STUB_BASE;
	image.set(loader, loaderAt);
	putLe32(image, loaderAt + loader.length, crc32(loader));
	return image;
}

/// True when @p image starts with the loader's stub: a first-install image.
export function isLoaderInstallImage(image) {
	const info = readImageInfo(image);
	return !!info && info.kind === KIND.STUB && info.base === STUB_BASE;
}

/// The app image inside a first-install image (slot A, as long as its info block says), or null.
export function installImageApp(image) {
	if (!isLoaderInstallImage(image)) return null;
	const app = image.subarray(SLOT_A_BASE - STUB_BASE, SLOT_A_END - STUB_BASE);
	const info = readImageInfo(app);
	if (!info || info.kind !== KIND.APP || info.base !== SLOT_A_BASE) return null;
	const length = (info.end - info.base) >>> 0;
	return length <= app.length ? app.subarray(0, length) : null;
}

/// What the loader finds wrong with @p length bytes of @p slot (the bytes of a
/// slot, slot A's address assumed) as services/src/boot_image.cpp's checkImage:
/// 0 none, 1 bad length, 2 bad stack, 3 bad entry, 4 no info, 5 wrong base,
/// 6 wrong length, 7 bad CRC. @p crc null skips the CRC check.
export function slotProblem(slot, length, crc = null) {
	if (length < INFO_OFFSET + INFO_BYTES || length > SLOT_CAPACITY || length > slot.length) return 1;
	const stack = le32(slot, 0);
	const entry = le32(slot, 4);
	if (stack % 4 !== 0 || stack <= RAM_BASE || stack > RAM_END) return 2;
	const target = (entry & ~1) >>> 0;
	if ((entry & 1) === 0 || target < SLOT_A_BASE + INFO_OFFSET || target >= SLOT_A_BASE + length) return 3;
	const info = readImageInfo(slot);
	if (!info || info.kind !== KIND.APP) return 4;
	if (info.base !== SLOT_A_BASE) return 5;
	if (((info.end - info.base) >>> 0) !== length) return 6;
	if (crc !== null && crc32(slot.subarray(0, length)) !== crc >>> 0) return 7;
	return 0;
}

export const PROBLEM_TEXT = {
	1: "bad length",
	2: "initial stack pointer not in RAM",
	3: "reset handler not inside the image",
	4: "no image info block",
	5: "linked for another address",
	6: "length differs from the info block",
	7: "CRC-32 differs",
	8: "flash read error",
};
