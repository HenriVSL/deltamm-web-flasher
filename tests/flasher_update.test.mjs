// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// The update-mode client against the simulated boot loader.

import test from "node:test";
import assert from "node:assert/strict";
import { fromHex, hex } from "../static/js/bytes.js";
import { frame, UpdateClient, probeUpdateMode, UpdateError } from "../static/js/flasher/update.js";
import { IMAGE_LOAD_ADDRESS, IMAGE_LIMIT_ADDRESS } from "../static/js/flasher/combiner.js";
import { SimRadio, pseudoRandom } from "../static/js/flasher/sim.js";

function image(size) {
	const b = new Uint8Array(size);
	for (let i = 0; i < size; i++) b[i] = (i * 13 + 5) & 0xff;
	return b;
}

async function session(radio) {
	const link = radio.link();
	const client = new UpdateClient(link);
	await client.start();
	await client.identify();
	return client;
}

test("frame layout matches the recorded frame (test_update_client.cpp)", () => {
	const data = fromHex("80bc002009fd000805fd000805fd000805fd000805fd000805fd000800000000");
	const expected = "010040000880bc002009fd000805fd000805fd000805fd000805fd000805fd000800000000e40706";
	assert.equal(hex(frame(0x08004000, data)), expected);
});

test("writes the image, pads the last frame and finishes", async () => {
	const radio = new SimRadio({ state: "update" });
	const client = await session(radio);
	assert.deepEqual(client.identity, { model: "D878UV2", version: "V100" });
	const bytes = image(1000);
	let last = 0;
	await client.write(IMAGE_LOAD_ADDRESS, bytes, { onProgress: (done, total) => { assert.equal(total, 1000); last = done; } });
	await client.finish();
	assert.equal(last, 1000);
	assert.equal(radio.frames, 32);
	assert.equal(radio.badChecksums, 0);
	assert.ok(radio.finished);
	assert.deepEqual(radio.flash.subarray(0, 1000), bytes);
	assert.ok(radio.flash.subarray(1000, 1024).every((x) => x === 0));
});

test("end to end: a 600 KB image reassembles byte for byte", async () => {
	const radio = new SimRadio({ state: "update" });
	const client = await session(radio);
	const bytes = pseudoRandom(600 * 1024 + 7, 5);
	await client.write(IMAGE_LOAD_ADDRESS, bytes);
	await client.finish();
	assert.deepEqual(radio.written().subarray(0, bytes.length), bytes);
	assert.equal(radio.highest, Math.ceil(bytes.length / 32) * 32);
});

for (const fault of ["refuseFrame", "silentFrame"]) {
	test(`stops at the first ${fault === "refuseFrame" ? "refused" : "unanswered"} frame and names its address`, async () => {
		const radio = new SimRadio({ state: "update", [fault]: 3 });
		const client = await session(radio);
		await assert.rejects(client.write(IMAGE_LOAD_ADDRESS, image(512)), (e) => e instanceof UpdateError && e.address === 0x08004060 && /0x08004060/.test(e.message));
		assert.equal(radio.frames, 4);
		assert.ok(!radio.finished);
	});
}

test("refuses to write before identify, or to a radio that is not a D878UV2", async () => {
	const radio = new SimRadio({ state: "update" });
	const client = new UpdateClient(radio.link());
	await client.start();
	await assert.rejects(client.write(IMAGE_LOAD_ADDRESS, image(64)), /not identified/);
	const other = new SimRadio({ state: "update", model: "D878UV" });
	const c2 = await session(other);
	assert.equal(c2.identity.model, "D878UV");
	await assert.rejects(c2.write(IMAGE_LOAD_ADDRESS, image(64)), /not identified as D878UV2/);
	assert.equal(radio.frames + other.frames, 0);
});

test("refuses ranges outside the image area", async () => {
	const radio = new SimRadio({ state: "update" });
	const client = await session(radio);
	await assert.rejects(client.write(IMAGE_LOAD_ADDRESS - 32, image(64)), /outside/);
	await assert.rejects(client.write(IMAGE_LOAD_ADDRESS, new Uint8Array(IMAGE_LIMIT_ADDRESS - IMAGE_LOAD_ADDRESS + 1)), /outside/);
	await assert.rejects(client.write(IMAGE_LIMIT_ADDRESS - 16, image(16)), /outside/);
	await assert.rejects(client.write(IMAGE_LOAD_ADDRESS, new Uint8Array(0)), /outside/);
	assert.equal(radio.frames, 0);
});

test("abort stops before the next frame and does not finish", async () => {
	const radio = new SimRadio({ state: "update" });
	const client = await session(radio);
	const controller = new AbortController();
	await assert.rejects(
		client.write(IMAGE_LOAD_ADDRESS, image(4096), { signal: controller.signal, onProgress: (done) => done >= 320 && controller.abort() }),
		/stopped by you/,
	);
	assert.equal(radio.frames, 10);
	assert.ok(!radio.finished);
});

test("probe: answers in update mode, silent when switched on normally", async () => {
	assert.equal(await probeUpdateMode(new SimRadio({ state: "update" }).link(), { attempts: 1 }), true);
	assert.equal(await probeUpdateMode(new SimRadio({ state: "normal" }).link(), { attempts: 2, pauseMs: 10 }), false);
});
