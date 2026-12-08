// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// The programming protocol's frames, as DeltaMM's radio side
// (services/src/d878uv2_programming.cpp) parses and answers them.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	checkReadReply, checksum, parseIdentity, ProgrammingSession, readFrame, TIMEOUT, writeFrame,
} from "../static/js/codeplug/protocol.js";
import { FakeLink } from "../static/js/serial.js";
import { CodeplugImage } from "../static/js/codeplug/image.js";

// Short waits: the scripted radios answer at once or never.
TIMEOUT.enter = 50;
TIMEOUT.reply = 100;

test("a read request is 'R', the address big-endian and the length", () => {
	assert.deepEqual(Array.from(readFrame(0x02500010)), [0x52, 0x02, 0x50, 0x00, 0x10, 0x10]);
});

test("a write is 'W', address, 16, data, the sum of address, length and data, then 06", () => {
	const f = writeFrame(0x02500000, new Uint8Array(16).fill(0x11));
	assert.equal(f.length, 24); // DeltaMM's WriteBytes
	assert.deepEqual(Array.from(f.subarray(0, 6)), [0x57, 0x02, 0x50, 0x00, 0x00, 0x10]);
	// 0x02 + 0x50 + 0x10 + 16 * 0x11 = 0x172 -> 0x72
	assert.equal(f[22], 0x72);
	assert.equal(f[22], checksum(f, 1, 22));
	assert.equal(f[23], 0x06);
	assert.throws(() => writeFrame(0, new Uint8Array(8)));
});

test("a read answer is checked: letter, echoed header, sum and ACK", () => {
	const data = Uint8Array.from({ length: 16 }, (_, i) => i * 3);
	const reply = new Uint8Array(24);
	reply.set([0x57, 0x00, 0x80, 0x00, 0x40, 0x10]);
	reply.set(data, 6);
	reply[22] = checksum(reply, 1, 22);
	reply[23] = 0x06;
	assert.equal(checkReadReply(reply, 0x00800040), null);
	assert.match(checkReadReply(reply, 0x00800050), /another address/);
	const bad = reply.slice();
	bad[22] ^= 1;
	assert.match(checkReadReply(bad, 0x00800040), /checksum/);
	const noAck = reply.slice();
	noAck[23] = 0x15;
	assert.match(checkReadReply(noAck, 0x00800040), /ACK/);
	assert.match(checkReadReply(reply.subarray(0, 10), 0x00800040), /no answer/);
});

test("DeltaMM's identity answer gives model, band code and version", () => {
	const id = Uint8Array.from([0x49, ...Buffer.from("D878UV2"), 0x03, ...Buffer.from("V101"), 0, 0, 0x06]);
	assert.deepEqual(parseIdentity(id), { model: "D878UV2", band: 3, version: "V101" });
	assert.equal(parseIdentity(id.subarray(0, 15)), null);
});

// A scripted radio: answers PROGRAM, identify and reads; drops the first
// answer to a chosen address.
function scripted({ dropAt = null, garbleAt = null } = {}) {
	let program = false, dropped = false, garbled = false;
	const rx = [];
	return new FakeLink((bytes, link) => {
		rx.push(...bytes);
		if (!program) {
			if (Buffer.from(rx).toString("latin1").endsWith("PROGRAM")) {
				program = true;
				rx.length = 0;
				link.feed(Uint8Array.of(0x51, 0x58, 0x06));
			}
			return;
		}
		while (rx.length) {
			if (rx[0] === 0x52 && rx.length >= 6) {
				const req = rx.splice(0, 6);
				const address = ((req[1] << 24) | (req[2] << 16) | (req[3] << 8) | req[4]) >>> 0;
				if (address === dropAt && !dropped) {
					dropped = true;
					continue;
				}
				const reply = new Uint8Array(24);
				reply.set(req);
				reply[0] = 0x57;
				for (let i = 0; i < 16; i++) reply[6 + i] = (address + i) & 0xff;
				reply[22] = checksum(reply, 1, 22);
				reply[23] = 0x06;
				if (address === garbleAt && !garbled) {
					garbled = true;
					reply[10] ^= 0x40;
				}
				link.feed(reply);
			} else if (rx[0] === 0x45 && rx.length >= 3) {
				rx.splice(0, 3);
				program = false;
				link.feed(Uint8Array.of(0x06));
			} else break;
		}
	});
}

test("rows are read with a checksum check; a bad or missing answer is asked again", async () => {
	const link = scripted({ garbleAt: 0x00800010, dropAt: 0x00800020 });
	const s = new ProgrammingSession(link);
	await s.enter();
	const img = new CodeplugImage();
	await s.readInto(img, 0x00800000, 0x40);
	assert.equal(s.retries, 2);
	for (let a = 0x00800000; a < 0x00800040; a += 16) {
		assert.deepEqual(Array.from(img.get(a, 16)), Array.from({ length: 16 }, (_, i) => (a + i) & 0xff));
	}
	assert.equal(await s.leave(), true);
	assert.equal(Buffer.from(link.written.at(-1)).toString(), "END");
});

test("no answer to PROGRAM explains that the radio must be on normally", async () => {
	const s = new ProgrammingSession(new FakeLink(() => {}));
	await assert.rejects(() => s.enter(), /switched on normally/);
});

test("a stopped session ends between rows", async () => {
	const controller = new AbortController();
	const s = new ProgrammingSession(scripted(), { signal: controller.signal });
	await s.enter();
	controller.abort();
	await assert.rejects(() => s.readRow(0x00800000), /stopped/);
});
