// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// The zip reader and writer.

import test from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { concat, crc32 } from "../static/js/bytes.js";
import { openZip, writeZip } from "../static/js/flasher/zip.js";
import { pseudoRandom } from "../static/js/flasher/sim.js";

// A zip with one stored and one deflated entry, built by hand (with an extra field and a comment).
function handZip(entries) {
	const enc = new TextEncoder();
	const local = [];
	const central = [];
	let offset = 0;
	const u16 = (v) => [v & 0xff, v >> 8];
	const u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, v >>> 24];
	for (const { name, data, method } of entries) {
		const body = method === 8 ? new Uint8Array(deflateRawSync(data)) : data;
		const n = enc.encode(name);
		const extra = Uint8Array.of(0xfe, 0xca, 2, 0, 1, 2);
		const crc = crc32(data);
		const lh = Uint8Array.from([...u32(0x04034b50), ...u16(20), ...u16(0), ...u16(method), 0, 0, 0, 0, ...u32(crc), ...u32(body.length), ...u32(data.length), ...u16(n.length), ...u16(extra.length), ...n, ...extra]);
		central.push(Uint8Array.from([...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0), ...u16(method), 0, 0, 0, 0, ...u32(crc), ...u32(body.length), ...u32(data.length), ...u16(n.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset), ...n]));
		local.push(lh, body);
		offset += lh.length + body.length;
	}
	const cd = concat(...central);
	const comment = enc.encode("archive comment");
	const end = Uint8Array.from([...u32(0x06054b50), 0, 0, 0, 0, ...u16(entries.length), ...u16(entries.length), ...u32(cd.length), ...u32(offset), ...u16(comment.length), ...comment]);
	return concat(...local, cd, end);
}

const text = new TextEncoder().encode("hello ".repeat(1000));
const random = pseudoRandom(5000, 9);

test("reads stored and deflated entries from bytes and from a Blob", async () => {
	const bytes = handZip([
		{ name: "dir/stored.bin", data: random, method: 0 },
		{ name: "dir/deflated.txt", data: text, method: 8 },
	]);
	for (const source of [bytes, new Blob([bytes])]) {
		const zip = await openZip(source);
		assert.deepEqual(zip.entries.map((e) => [e.name, e.method, e.size]), [["dir/stored.bin", 0, 5000], ["dir/deflated.txt", 8, text.length]]);
		assert.deepEqual(await zip.read(zip.entries[0]), random);
		assert.deepEqual(await zip.read(zip.entries[1]), text);
	}
});

test("detects damage and non-zip input", async () => {
	const bytes = handZip([{ name: "a.bin", data: random, method: 0 }]);
	const damaged = bytes.slice();
	damaged[100] ^= 1;
	const zip = await openZip(damaged);
	await assert.rejects(zip.read(zip.entries[0]), /CRC mismatch/);
	await assert.rejects(openZip(random), /not a zip/);
	await assert.rejects(openZip(new Uint8Array(10)), /not a zip/);
});

test("writer output reads back, with UTF-8 names", async () => {
	const bytes = writeZip([{ name: "x/manifest.json", data: '{"a":1}' }, { name: "x/päivä.bin", data: random }]);
	const zip = await openZip(bytes);
	assert.deepEqual(zip.entries.map((e) => e.name), ["x/manifest.json", "x/päivä.bin"]);
	assert.equal(new TextDecoder().decode(await zip.read(zip.entries[0])), '{"a":1}');
	assert.deepEqual(await zip.read(zip.entries[1]), random);
});
