// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// Copyright (c) 2026 The RadioFoundry Authors
//
// A small ZIP reader and writer. The reader works on a Blob (a File the visitor
// picked) or on bytes in memory; from a Blob it reads only the central
// directory and the entries asked for, so the 30 MB AnyTone release zip is not
// loaded whole. Stored and deflated entries; deflate goes through the
// platform's DecompressionStream("deflate-raw") (browsers, Node 20+). No zip64,
// no encryption. The writer (stored entries only) makes the backup bundle; its
// header-building helper is adapted from the DM32 Web CPS & Flasher's zip.js.

import { concat, crc32 } from "../bytes.js";

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/// Reads byte ranges from a Blob or from bytes in memory.
function rangeReader(source) {
	if (typeof Blob !== "undefined" && source instanceof Blob) {
		return {
			size: source.size,
			read: async (start, end) => new Uint8Array(await source.slice(start, end).arrayBuffer()),
		};
	}
	const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
	return { size: bytes.length, read: async (start, end) => bytes.subarray(start, end) };
}

async function inflateRaw(bytes) {
	if (typeof DecompressionStream === "undefined") throw new Error("this browser cannot unpack zip files (no DecompressionStream)");
	const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

function decodeName(raw, utf8) {
	// Flag bit 11 says UTF-8; otherwise CP437, which matches ASCII for the names that matter here.
	return utf8 ? new TextDecoder().decode(raw) : String.fromCharCode(...raw);
}

/// Opens a zip archive. Returns { entries, read(entry) }, where each entry is
/// { name, size, compressedSize, method, crc, directory } and read() resolves
/// with the entry's bytes after checking its size and CRC-32.
export async function openZip(source) {
	const src = rangeReader(source);
	if (src.size < 22) throw new Error("not a zip file (too short)");
	// The end-of-central-directory record sits in the last 22 + up to 65535 (comment) bytes.
	const tailStart = Math.max(0, src.size - (22 + 0xffff));
	const tail = await src.read(tailStart, src.size);
	const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
	let e = tail.length - 22;
	while (e >= 0 && tv.getUint32(e, true) !== EOCD) e--;
	if (e < 0) throw new Error("not a zip file (no central directory)");
	const count = tv.getUint16(e + 10, true);
	const cdSize = tv.getUint32(e + 12, true);
	const cdOffset = tv.getUint32(e + 16, true);
	if (count === 0xffff || cdOffset === 0xffffffff) throw new Error("zip64 archives are not supported");
	if (cdOffset + cdSize > src.size) throw new Error("the zip file is truncated");

	const cd = await src.read(cdOffset, cdOffset + cdSize);
	const v = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
	const entries = [];
	let p = 0;
	for (let i = 0; i < count; i++) {
		if (p + 46 > cd.length || v.getUint32(p, true) !== CENTRAL) throw new Error("damaged zip directory");
		const flags = v.getUint16(p + 8, true);
		const nameLen = v.getUint16(p + 28, true);
		const extraLen = v.getUint16(p + 30, true);
		const commentLen = v.getUint16(p + 32, true);
		const name = decodeName(cd.subarray(p + 46, p + 46 + nameLen), (flags & 0x800) !== 0);
		entries.push({
			name,
			flags,
			method: v.getUint16(p + 10, true),
			crc: v.getUint32(p + 16, true),
			compressedSize: v.getUint32(p + 20, true),
			size: v.getUint32(p + 24, true),
			localOffset: v.getUint32(p + 42, true),
			directory: name.endsWith("/"),
		});
		p += 46 + nameLen + extraLen + commentLen;
	}

	async function read(entry) {
		if (entry.flags & 1) throw new Error(`${entry.name}: encrypted zip entries are not supported`);
		const lh = await src.read(entry.localOffset, entry.localOffset + 30);
		const lv = new DataView(lh.buffer, lh.byteOffset, lh.byteLength);
		if (lh.length < 30 || lv.getUint32(0, true) !== LOCAL) throw new Error(`${entry.name}: damaged zip entry`);
		const dataAt = entry.localOffset + 30 + lv.getUint16(26, true) + lv.getUint16(28, true);
		if (dataAt + entry.compressedSize > src.size) throw new Error(`${entry.name}: the zip file is truncated`);
		const body = await src.read(dataAt, dataAt + entry.compressedSize);
		let data;
		if (entry.method === 0) data = body.slice();
		else if (entry.method === 8) data = await inflateRaw(body);
		else throw new Error(`${entry.name}: unsupported compression method ${entry.method}`);
		if (data.length !== entry.size) throw new Error(`${entry.name}: wrong size after unpacking, the file is damaged`);
		if (crc32(data) !== entry.crc) throw new Error(`${entry.name}: CRC mismatch, the file is damaged`);
		return data;
	}

	return { entries, read };
}

/// True when @p bytes start like a zip archive.
export const looksLikeZip = (bytes) => bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4;

function header(fields) {
	const out = new Uint8Array(fields.reduce((n, [size]) => n + size, 0));
	const v = new DataView(out.buffer);
	let at = 0;
	for (const [size, value] of fields) {
		if (size === 2) v.setUint16(at, value, true);
		else if (size === 4) v.setUint32(at, value >>> 0, true);
		else out.set(value, at);
		at += size;
	}
	return out;
}

function dosTime(d) {
	return {
		time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
		date: ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
	};
}

/// Writes a zip with stored (uncompressed) entries: [{ name, data }] where
/// data is a Uint8Array or a string (UTF-8).
export function writeZip(entries, when = new Date()) {
	const enc = new TextEncoder();
	const { time, date } = dosTime(when);
	const parts = [];
	const central = [];
	let offset = 0;
	for (const entry of entries) {
		const data = typeof entry.data === "string" ? enc.encode(entry.data) : entry.data;
		const name = enc.encode(entry.name);
		const crc = crc32(data);
		const local = header([[4, LOCAL], [2, 20], [2, 0x800], [2, 0], [2, time], [2, date], [4, crc],
			[4, data.length], [4, data.length], [2, name.length], [2, 0], [name.length, name]]);
		parts.push(local, data);
		central.push(header([[4, CENTRAL], [2, 20], [2, 20], [2, 0x800], [2, 0], [2, time], [2, date], [4, crc],
			[4, data.length], [4, data.length], [2, name.length], [2, 0], [2, 0], [2, 0], [2, 0], [4, 0], [4, offset],
			[name.length, name]]));
		offset += local.length + data.length;
	}
	const cd = concat(...central);
	const end = header([[4, EOCD], [2, 0], [2, 0], [2, entries.length], [2, entries.length], [4, cd.length], [4, offset], [2, 0]]);
	return concat(...parts, cd, end);
}
