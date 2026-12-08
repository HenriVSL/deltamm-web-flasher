// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// A sparse picture of the radio's codeplug memory: the 16-byte rows read from
// the radio (or loaded from a file), keyed by address. The editor patches
// bytes in place and never invents rows it was not given, except when a new
// entry is placed where nothing was read (create()).
//
// Image file (.d878img), all numbers little-endian:
//   0   "D878CPLG"                 magic, 8 bytes
//   8   u32 format version         1
//   12  u32 metadata length M
//   16  M bytes of UTF-8 JSON      {model, version, band, source, savedAt}
//   ... segments to the end: u32 address, u32 length (a multiple of 16), data

import { ROW } from "./layout.js";

const MAGIC = "D878CPLG";
const FORMAT = 1;

export class ImageError extends Error {}

export class CodeplugImage {
	constructor() {
		this.rows = new Map(); // row address -> Uint8Array(16)
		this.meta = {};
	}

	clone() {
		const c = new CodeplugImage();
		for (const [a, r] of this.rows) c.rows.set(a, r.slice());
		c.meta = { ...this.meta };
		return c;
	}

	get size() {
		return this.rows.size * ROW;
	}

	/// True if every byte of [address, address + length) is held.
	has(address, length = 1) {
		for (let a = rowOf(address); a < address + length; a += ROW) if (!this.rows.has(a)) return false;
		return true;
	}

	/// The bytes of [address, address + length); throws if any row is missing.
	get(address, length) {
		const out = new Uint8Array(length);
		for (let a = rowOf(address); a < address + length; a += ROW) {
			const row = this.rows.get(a);
			if (!row) throw new ImageError(`codeplug bytes at 0x${a.toString(16)} were not read`);
			copyOverlap(row, a, out, address);
		}
		return out;
	}

	/// Overwrites held bytes; throws if a row is missing (see create()).
	set(address, bytes) {
		for (let a = rowOf(address); a < address + bytes.length; a += ROW) {
			if (!this.rows.has(a)) throw new ImageError(`codeplug bytes at 0x${a.toString(16)} were not read`);
		}
		for (let a = rowOf(address); a < address + bytes.length; a += ROW) copyOverlap(bytes, address, this.rows.get(a), a);
	}

	/// Adds missing rows of [address, address + length) filled with @p fill,
	/// for a new entry placed where nothing was read. Held rows stay as they are.
	create(address, length, fill = 0x00) {
		for (let a = rowOf(address); a < address + length; a += ROW) {
			if (!this.rows.has(a)) this.rows.set(a, new Uint8Array(ROW).fill(fill));
		}
	}

	/// Stores a row read from the radio.
	putRow(address, row) {
		if (address % ROW || row.length !== ROW) throw new ImageError("rows are 16 bytes on a 16-byte boundary");
		this.rows.set(address, Uint8Array.from(row));
	}

	addresses() {
		return [...this.rows.keys()].sort((a, b) => a - b);
	}

	/// Rows of this image that differ from @p base or that @p base lacks, rising.
	changedRows(base) {
		const out = [];
		for (const a of this.addresses()) {
			const b = base.rows.get(a);
			if (!b || !sameRow(b, this.rows.get(a))) out.push(a);
		}
		return out;
	}

	/// Contiguous runs of held rows: [{address, length}].
	segments() {
		const out = [];
		for (const a of this.addresses()) {
			const last = out[out.length - 1];
			if (last && last.address + last.length === a) last.length += ROW;
			else out.push({ address: a, length: ROW });
		}
		return out;
	}

	/// The image file's bytes.
	serialize() {
		const meta = new TextEncoder().encode(JSON.stringify(this.meta));
		const segs = this.segments();
		const total = 16 + meta.length + segs.reduce((n, s) => n + 8 + s.length, 0);
		const out = new Uint8Array(total);
		const view = new DataView(out.buffer);
		out.set(new TextEncoder().encode(MAGIC), 0);
		view.setUint32(8, FORMAT, true);
		view.setUint32(12, meta.length, true);
		out.set(meta, 16);
		let at = 16 + meta.length;
		for (const s of segs) {
			view.setUint32(at, s.address, true);
			view.setUint32(at + 4, s.length, true);
			at += 8;
			out.set(this.get(s.address, s.length), at);
			at += s.length;
		}
		return out;
	}

	static parse(bytes) {
		bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
		if (bytes.length < 16 || new TextDecoder().decode(bytes.subarray(0, 8)) !== MAGIC) {
			throw new ImageError("not a D878UVII codeplug image file");
		}
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		if (view.getUint32(8, true) !== FORMAT) throw new ImageError("image file of an unknown format version");
		const metaLength = view.getUint32(12, true);
		if (16 + metaLength > bytes.length) throw new ImageError("image file is cut short");
		const img = new CodeplugImage();
		try {
			img.meta = JSON.parse(new TextDecoder().decode(bytes.subarray(16, 16 + metaLength)) || "{}");
		} catch {
			throw new ImageError("image file metadata is damaged");
		}
		let at = 16 + metaLength;
		while (at < bytes.length) {
			if (at + 8 > bytes.length) throw new ImageError("image file is cut short");
			const address = view.getUint32(at, true), length = view.getUint32(at + 4, true);
			at += 8;
			if (address % ROW || length % ROW || at + length > bytes.length) throw new ImageError("image file segment is damaged");
			for (let i = 0; i < length; i += ROW) img.rows.set(address + i, bytes.slice(at + i, at + i + ROW));
			at += length;
		}
		return img;
	}
}

const rowOf = (address) => address - (address % ROW);

function sameRow(a, b) {
	for (let i = 0; i < ROW; i++) if (a[i] !== b[i]) return false;
	return true;
}

// Copies the overlap of src (starting at address srcAt) into dst (starting at dstAt).
function copyOverlap(src, srcAt, dst, dstAt) {
	const from = Math.max(srcAt, dstAt);
	const to = Math.min(srcAt + src.length, dstAt + dst.length);
	for (let a = from; a < to; a++) dst[a - dstAt] = src[a - srcAt];
}
