// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// Byte helpers shared by the flasher and the codeplug editor. Runs in browsers
// and in Node 20+ (tests): both have crypto.subtle and TextEncoder.

export const le16 = (b, at) => b[at] | (b[at + 1] << 8);
export const le32 = (b, at) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
export const be32 = (b, at) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

export function putLe16(b, at, v) {
	b[at] = v & 0xff;
	b[at + 1] = (v >>> 8) & 0xff;
}

export function putLe32(b, at, v) {
	b[at] = v & 0xff;
	b[at + 1] = (v >>> 8) & 0xff;
	b[at + 2] = (v >>> 16) & 0xff;
	b[at + 3] = (v >>> 24) & 0xff;
}

export function putBe32(b, at, v) {
	b[at] = (v >>> 24) & 0xff;
	b[at + 1] = (v >>> 16) & 0xff;
	b[at + 2] = (v >>> 8) & 0xff;
	b[at + 3] = v & 0xff;
}

export const hex = (bytes) => Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("");
export const hexAddress = (a) => "0x" + (a >>> 0).toString(16).padStart(8, "0");

export function fromHex(text) {
	const clean = text.replace(/[^0-9a-f]/gi, "");
	const out = new Uint8Array(clean.length >> 1);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
	return out;
}

export function concat(...parts) {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

export const ascii = (text) => new TextEncoder().encode(text);

/// Text up to the first NUL (or 0xFF), Latin-1, trailing spaces trimmed.
export function cString(bytes) {
	let end = bytes.findIndex((x) => x === 0 || x === 0xff);
	if (end < 0) end = bytes.length;
	return String.fromCharCode(...bytes.subarray(0, end)).replace(/\s+$/, "");
}

export function equal(a, b) {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/// Every position where @p needle starts in @p haystack.
export function findAll(haystack, needle) {
	const hits = [];
	outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
		for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
		hits.push(i);
	}
	return hits;
}

export async function sha256(bytes) {
	return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

let crcTable = null;
/// CRC-32 as zlib computes it.
export function crc32(bytes, crc = 0) {
	if (!crcTable) {
		crcTable = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			crcTable[n] = c >>> 0;
		}
	}
	crc = ~crc >>> 0;
	for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
	return ~crc >>> 0;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/// Offers @p bytes to the visitor as a download named @p name.
export function download(name, bytes, type = "application/octet-stream") {
	const url = URL.createObjectURL(new Blob([bytes], { type }));
	const a = Object.assign(document.createElement("a"), { href: url, download: name });
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 10000);
}
