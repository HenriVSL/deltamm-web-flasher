// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// DeltaMM's loader: the protocol frames against replies recorded from the C++
// loader_sim, the clients against the simulated loader (upload, resume,
// commit modes, trial, roll back, refusals), and the loader images.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { crc32, fromHex, hex, le32, sha256 } from "../static/js/bytes.js";
import {
	DeltaMmClient, LinkError, LoaderClient, LoaderError, SLOT, STATUS, describeAppLoader, describeLoaderInfo, encodeReply, parseAppInfo,
	parseLoaderInfo, probeDmm, request, trialBlocksUpload,
} from "../static/js/flasher/loader.js";
import {
	INSTALL_IMAGE_BYTES, LOADER_BASE, SLOT_A_BASE, SLOT_CAPACITY, STUB_BASE, checkLoaderImage, checkSlotImage, checkStubImage, imageKind,
	installImageApp, isLoaderInstallImage, makeLoaderInstallImage, readImageInfo, slotProblem,
} from "../static/js/flasher/loader_images.js";
import { checkImage, fillSlot, findSlot } from "../static/js/flasher/combiner.js";
import { UpdateClient } from "../static/js/flasher/update.js";
import { SimLoader, SimRadio, makeSimImage, makeSimLoaderImage, makeSimSlotImage, makeSimStub, pseudoRandom } from "../static/js/flasher/sim.js";

const old = () => makeSimSlotImage({ version: "0.1.0-old", seed: 5, size: 200 * 1024 });
const next = (version = "0.2.0-new", size = 100 * 1024) => makeSimSlotImage({ version, seed: 6, size });

/// A radio with DeltaMM and its loader, restarted into loader mode; resolves with { radio, link, client }.
async function inLoader(options = {}) {
	const radio = SimRadio.withLoader(old(), options);
	assert.equal(radio.state, "normal");
	const app = radio.link();
	await new DeltaMmClient(app).enterLoader(false);
	assert.ok(app.closed, "the app's port goes away");
	assert.equal(radio.state, "loader");
	const link = radio.link();
	return { radio, link, client: new LoaderClient(link) };
}

async function appInfo(radio) {
	return new DeltaMmClient(radio.link()).info();
}

test("frames match replies recorded from the C++ loader_sim", () => {
	assert.equal(hex(request("i")), "dd69");
	assert.equal(hex(request("k", fromHex("00000000 00100000"))), "dd6b0000000000100000");
	// A commit with a length past the slot: rejected (6), problem 1 (bad length).
	assert.equal(hex(encodeReply("c", Uint8Array.of(1), STATUS.IMAGE_REJECTED)), "dd6301000106de503489");
	// An unknown letter.
	assert.equal(hex(encodeReply(0x5a, new Uint8Array(0), STATUS.BAD_REQUEST)), "dd5a0000fe287cf249");

	const loader = parseLoaderInfo(fromHex(
		"444d4c440107443837385556320c302e32352e302d36484c2d3800500008003007000080070800200700010000200300fb15866a09302e312e302d6f6c6400000000000000000000000003000001",
	));
	assert.deepEqual(loader, {
		protocol: 1, model: "D878UV2", version: "0.25.0-6HL-8",
		slotA: 0x08005000, slotASize: 0x73000, slotB: 0x08078000, slotBSize: 0x72000,
		a: { state: SLOT.CONFIRMED, manual: false, length: 204800, crc: 0x6a8615fb, version: "0.1.0-old" },
		b: { state: SLOT.EMPTY, manual: false, length: 0, crc: 0, version: "" },
		attempts: 0, maxAttempts: 3, fallback: 0, swapActive: false, stayReason: 1,
	});
	assert.deepEqual(describeLoaderInfo(loader).slice(0, 3), ["DeltaMM loader 0.25.0-6HL-8, protocol 1, D878UV2", "Waiting: asked for", "Run slot: confirmed, 204800 bytes, CRC 6a8615fb, version 0.1.0-old"]);

	const app = parseAppInfo(fromHex("00000000000000ffff09302e312e302d6f6c6401000000030000"));
	assert.equal(app.version, "0.1.0-old");
	assert.equal(app.remappedBlocks, -1);
	assert.deepEqual(app.loader, { present: true, trial: false, manual: false, attempts: 0, maxAttempts: 3, previousKept: false, fallback: 0 });
	assert.equal(parseAppInfo(fromHex("0100000000000000000130")).loader.present, false, "an app without the loader status");
	assert.equal(parseLoaderInfo(fromHex("444d4c4401")), null);
});

test("the simulated loader answers like the C++ one", async () => {
	// The same state as the recording above, apart from the loader's own version.
	const radio = SimRadio.withLoader(makeSimSlotImage({ version: "0.1.0-old", seed: 5, size: 204800 }));
	await new DeltaMmClient(radio.link()).enterLoader();
	const info = await new LoaderClient(radio.link()).info();
	assert.equal(info.a.length, 204800);
	assert.equal(info.stayReason, 1);
	assert.equal(info.slotASize, 0x73000);
	const link = radio.link();
	await link.write(request("c", Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 1)));
	assert.equal(hex(await link.read(10, 100)), "dd6301000106de503489");
	await link.write(Uint8Array.of(0xdd, 0x5a));
	assert.equal(hex(await link.read(9, 100)), "dd5a0000fe287cf249");
});

test("probe tells the app, the loader and the factory firmware apart", async () => {
	const radio = SimRadio.withLoader(old());
	const app = await probeDmm(radio.link());
	assert.equal(app.kind, "app");
	assert.equal(app.info.version, "0.1.0-old");
	assert.match(describeAppLoader(app.info.loader), /image confirmed; previous image not kept/);
	radio.powerOn("loader"); // PTT + PF1
	const loader = await probeDmm(radio.link());
	assert.equal(loader.kind, "loader");
	assert.equal(loader.info.stayReason, 2);
	assert.equal(await probeDmm(new SimRadio().link(), { timeoutMs: 50 }), null, "the factory firmware does not answer");
	const plain = new SimRadio({ firmware: "dmm", dmmVersion: "0.26.0" });
	const p = await probeDmm(plain.link());
	assert.equal(p.info.version, "0.26.0");
	assert.equal(p.info.loader.present, false);
	await assert.rejects(new DeltaMmClient(plain.link()).enterLoader(), /no loader installed/);
	await assert.rejects(new DeltaMmClient(plain.link()).confirm(), /did not confirm/);
	const busy = SimRadio.withLoader(old(), { busy: true });
	await assert.rejects(new DeltaMmClient(busy.link()).enterLoader(), /busy/);
	assert.equal(busy.state, "normal");
});

test("upload as a trial, the new image runs, Keep it", async () => {
	const { radio, client } = await inLoader();
	const image = next("0.2.0-new", 250 * 1024 + 8);
	let last = 0;
	const report = await client.upload(image, { manual: true, onProgress: (done, total) => { assert.equal(total, image.length); last = done; } });
	assert.equal(last, image.length);
	assert.equal(report.writtenChunks, 63);
	assert.equal(report.erased, false, "slot B was empty and erased");
	assert.equal(report.crc, crc32(image));
	const info = await client.info();
	assert.equal(info.b.state, SLOT.COMMITTED);
	assert.equal(info.b.manual, true);
	assert.equal(info.b.version, "0.2.0-new");
	await client.restart();
	assert.equal(radio.state, "normal");
	let app = await appInfo(radio);
	assert.equal(app.version, "0.2.0-new");
	assert.deepEqual(app.loader, { present: true, trial: true, manual: true, attempts: 1, maxAttempts: 3, previousKept: true, fallback: 0 });
	await new DeltaMmClient(radio.link()).confirm();
	app = await appInfo(radio);
	assert.equal(app.loader.trial, false);
	assert.equal(app.loader.previousKept, true);
	assert.deepEqual(radio.loader.slotA.subarray(0, image.length), image);
});

test("Go back: roll back brings the previous image, also after Keep it", async () => {
	const { radio, client } = await inLoader();
	await client.upload(next(), { manual: true });
	await client.restart();
	assert.equal((await appInfo(radio)).version, "0.2.0-new");
	await new DeltaMmClient(radio.link()).enterLoader(true);
	let app = await appInfo(radio);
	assert.equal(app.version, "0.1.0-old");
	assert.equal(app.loader.fallback, 3, "asked for");
	assert.equal(app.loader.previousKept, false, "the trial image that went out is marked failed");
	// Confirmed, then rolled back from loader mode: the confirmed previous image comes back.
	const second = await inLoader();
	await second.client.upload(next(), { manual: false });
	await second.client.restart();
	await new DeltaMmClient(second.radio.link()).confirm();
	await new DeltaMmClient(second.radio.link()).enterLoader(false);
	await new LoaderClient(second.radio.link()).restart(1);
	app = await appInfo(second.radio);
	assert.equal(app.version, "0.1.0-old");
	assert.equal(app.loader.previousKept, true, "a rollback after a confirmation keeps the other image");
});

test("automatic confirmation after the image has run a while", async () => {
	const { radio, client } = await inLoader({ confirmAfterMs: 30 });
	await client.upload(next(), { manual: false });
	await client.restart();
	let app = await appInfo(radio);
	assert.deepEqual([app.loader.trial, app.loader.manual], [true, false]);
	await new Promise((r) => setTimeout(r, 60));
	app = await appInfo(radio);
	assert.equal(app.loader.trial, false);
	assert.ok(radio.events.includes("app confirmed itself"));
});

test("3 starts without Keep it: the loader brings the previous image back", async () => {
	const { radio, client } = await inLoader();
	await client.upload(next(), { manual: true });
	await client.restart();
	assert.equal((await appInfo(radio)).loader.attempts, 1);
	radio.powerOn("normal");
	radio.powerOn("normal");
	let app = await appInfo(radio);
	assert.equal(app.version, "0.2.0-new");
	assert.equal(app.loader.attempts, 3);
	radio.powerOn("normal");
	app = await appInfo(radio);
	assert.equal(app.version, "0.1.0-old");
	assert.equal(app.loader.trial, false);
	assert.equal(app.loader.fallback, 1, "used its starts");
	assert.ok(radio.events.includes("loader: swap: revert"));
});

test("an image that crashes at every start goes back by itself", async () => {
	const { radio, client } = await inLoader();
	await client.upload(next("0.3.0-crash"), { manual: true });
	await client.restart();
	const app = await appInfo(radio);
	assert.equal(app.version, "0.1.0-old");
	assert.equal(app.loader.fallback, 1);
	assert.equal(radio.events.filter((e) => /crashes/.test(e)).length, 3);
});

test("an upload cut off by a pulled cable is picked up where it stopped", async () => {
	const { radio, client } = await inLoader({ cutAfterWrites: 11 });
	const image = next("0.2.0-new", 100 * 1024);
	await assert.rejects(client.upload(image, { manual: true }), (e) => e instanceof LinkError && /lost|gone/.test(e.message));
	assert.equal(radio.state, "loader");
	assert.equal(radio.loader.record.b.state, SLOT.EMPTY, "nothing committed");
	const again = new LoaderClient(radio.link());
	const logs = [];
	const report = await again.upload(image, { manual: true, log: (t) => logs.push(t) });
	assert.equal(report.erased, false);
	assert.equal(report.skippedChunks, 11, "the chunk whose reply was lost had landed");
	assert.equal(report.writtenChunks, 14);
	assert.match(logs.join("\n"), /11 of 25 chunks are already/);
	await again.restart();
	assert.equal((await appInfo(radio)).version, "0.2.0-new");
});

test("a different image half-written is erased first; a corrupt chunk is sent again", async () => {
	const { radio, client } = await inLoader();
	await client.erase(0);
	await client.write(0, next("other", 100 * 1024).subarray(0, 4096));
	const report = await client.upload(next(), { manual: true, corruptChunk: 5 });
	assert.equal(report.erased, true);
	assert.equal(report.retries, 1);
	assert.equal(report.writtenChunks, 25);
	assert.equal(radio.loader.record.b.state, SLOT.COMMITTED);
	// A committed download is erased again by the next upload.
	const r2 = await client.upload(next("0.2.1"), { manual: false });
	assert.equal(r2.erased, true);
	assert.equal(radio.loader.record.b.mode, 0);
});

test("commit only after the whole range checks out", async () => {
	const { radio, client } = await inLoader();
	const image = next();
	const handle = radio.loader.handle.bind(radio.loader);
	radio.loader.handle = (req) => {
		const out = handle(req);
		if (req[1] === 0x6b && le32(req, 6) === image.length) radio.loader.slotB[1000] ^= 0xff; // flash changed under us
		return req[1] === 0x6b && le32(req, 6) === image.length ? handle(req) : out;
	};
	await assert.rejects(client.upload(image, { manual: true }), /CRC-32 .* differs .* nothing was committed/);
	assert.equal(radio.loader.record.b.state, SLOT.EMPTY);
});

test("refusals: plain and other images, model, size, trial, bad CRC", async () => {
	const { radio, client } = await inLoader();
	const plain = makeSimImage();
	await assert.rejects(client.upload(plain), /no image info block/);
	const plainWithInfo = makeSimSlotImage();
	plainWithInfo.set(Uint8Array.of(0x00, 0x40, 0x00, 0x08), 0x158); // linked for 0x08004000
	await assert.rejects(client.upload(plainWithInfo), /plain image for 0x08004000/);
	await assert.rejects(client.upload(makeSimStub()), /another kind of image/);
	await assert.rejects(client.upload(makeSimLoaderImage()), /another kind of image/);
	assert.equal(radio.loader.record.b.state, SLOT.EMPTY);
	assert.equal(radio.loaderWrites, 0, "nothing was sent");

	// Wrong CRC at commit; bad chunk CRC; write into a slot that is not erased.
	const image = next();
	await client.erase(image.length);
	await assert.rejects(client.write(0, image.subarray(0, 4096), { badCrc: true }), (e) => e instanceof LoaderError && e.status === STATUS.BAD_CRC);
	for (let at = 0; at < image.length; at += 4096) await client.write(at, image.subarray(at, at + 4096));
	await assert.rejects(client.commit(image.length, crc32(image) ^ 1, false), (e) => e.status === STATUS.IMAGE_REJECTED && e.problem === 7 && /CRC-32 differs/.test(e.message));
	await assert.rejects(client.write(0, image.subarray(0, 4096)), /not erased/);
	await client.erase(0);

	// Another model.
	const other = await inLoader();
	other.radio.loader.model = "D878UV";
	await assert.rejects(other.client.upload(next()), /model "D878UV"/);
	// Larger than slot B (an image that would pass its own checks otherwise).
	await assert.rejects(client.upload(next("big", SLOT_CAPACITY + 4096)), /more than its/);

	// The running image on trial and the only confirmed one in slot B.
	await client.upload(next(), { manual: true });
	await client.restart();
	await new DeltaMmClient(radio.link()).enterLoader();
	const loader = new LoaderClient(radio.link());
	const info = await loader.info();
	assert.ok(trialBlocksUpload(info));
	await assert.rejects(loader.upload(next("0.2.2")), /only confirmed image/);
	await assert.rejects(loader.erase(0), /refused/);
});

test("abort stops before the next chunk and commits nothing", async () => {
	const { radio, client } = await inLoader();
	const controller = new AbortController();
	await assert.rejects(client.upload(next(), { signal: controller.signal, onProgress: (done) => done >= 8192 && controller.abort() }), /stopped by you/);
	assert.equal(radio.loader.record.b.state, SLOT.EMPTY);
});

// ---------------------------------------------------------------- images

test("image kinds and checks", () => {
	const slot = makeSimSlotImage();
	const stub = makeSimStub();
	const loader = makeSimLoaderImage();
	assert.equal(checkSlotImage(slot), null);
	assert.equal(checkStubImage(stub), null);
	assert.equal(checkLoaderImage(loader), null);
	assert.deepEqual([imageKind(slot), imageKind(stub), imageKind(loader), imageKind(makeSimImage())], ["slot", "stub", "loader", "none"]);
	assert.deepEqual(readImageInfo(slot), { kind: 1, base: SLOT_A_BASE, end: SLOT_A_BASE + slot.length, version: "0.0.0-practice" });
	assert.match(checkStubImage(slot), /another kind/);
	assert.match(checkLoaderImage(stub), /another kind/);
	const short = slot.slice(0, slot.length - 4);
	assert.match(checkSlotImage(short), /its info block says/);
	assert.equal(slotProblem(slot, slot.length, crc32(slot)), 0);
	assert.equal(slotProblem(slot, slot.length, crc32(slot) ^ 1), 7);
	assert.equal(slotProblem(slot, slot.length - 4), 6);

	// Plain flashing (update mode) refuses a slot image; a filled boot slot changes nothing else.
	assert.match(checkImage(slot), /linked for 0x08005000.*update over USB/);
	const filled = fillSlot(slot, pseudoRandom(2048, 9));
	assert.equal(findSlot(filled).state, "filled");
	assert.equal(checkSlotImage(filled), null);
});

test("the first-install image: stub, app padded to slot A's end, erased slot B and record, loader with its CRC", () => {
	const stub = makeSimStub();
	const app = fillSlot(makeSimSlotImage(), pseudoRandom(2048, 9));
	const loader = makeSimLoaderImage();
	const image = makeLoaderInstallImage(stub, app, loader);
	assert.equal(image.length, INSTALL_IMAGE_BYTES);
	assert.equal(image.length, 987136);
	assert.deepEqual(image.subarray(0, stub.length), stub);
	assert.ok(image.subarray(stub.length, 0x1000).every((b) => b === 0xff));
	assert.deepEqual(image.subarray(0x1000, 0x1000 + app.length), app);
	const loaderAt = LOADER_BASE - STUB_BASE;
	assert.ok(image.subarray(0x1000 + app.length, loaderAt).every((b) => b === 0xff));
	assert.deepEqual(image.subarray(loaderAt, loaderAt + loader.length), loader);
	assert.equal(le32(image, loaderAt + loader.length), crc32(loader));
	assert.ok(image.subarray(loaderAt + loader.length + 4).every((b) => b === 0xff));
	assert.equal(checkImage(image), null, "it passes the update-mode image check");
	assert.ok(isLoaderInstallImage(image));
	assert.equal(imageKind(image), "install");
	assert.deepEqual(installImageApp(image), app);
	assert.equal(findSlot(image).state, "filled", "the boot slot comes only from the app");
	assert.throws(() => makeLoaderInstallImage(app, app, loader), /another kind/);
	assert.throws(() => makeLoaderInstallImage(stub, makeSimImage(), loader), /no image info block/);
});

test("written in update mode, the first-install image starts DeltaMM with its loader", async () => {
	const radio = new SimRadio({ state: "update" });
	const app = makeSimSlotImage({ version: "0.5.0" });
	const image = makeLoaderInstallImage(makeSimStub(), app, makeSimLoaderImage());
	const client = new UpdateClient(radio.link());
	await client.start();
	await client.identify();
	await client.write(0x08004000, image);
	await client.finish();
	assert.equal(radio.firmware, "loader");
	assert.equal(radio.state, "normal");
	const info = await appInfo(radio);
	assert.equal(info.version, "0.5.0");
	assert.equal(info.loader.present, true);
	assert.equal(radio.loader.record.a.crc, crc32(app), "the loader adopted the app");
});

const VECTOR_DIR = "/home/hene/Documents/AnytoneSoftware/wt/integration/build/fw-d878uv2-loader/boards/anytone_d878uv2/";
const VECTOR_SHA256 = "6c302c1a72852c37e247640caf65bfff86a307855c2185a8a34fefb3d741d027";
test("composition is byte-identical to dmm-radio prepare --loader (local build, skipped when absent)", { skip: !existsSync(VECTOR_DIR + "dmm_loader.bin") && "no local loader build" }, async (t) => {
	const read = (name) => new Uint8Array(readFileSync(VECTOR_DIR + name));
	const stub = read("dmm_stub.bin");
	const app = read("deltamm_loader_slot.bin");
	const loader = read("dmm_loader.bin");
	if (readImageInfo(app)?.version !== "0.25.0-6HL-8") return t.skip("the build folder holds another build now");
	assert.equal(await sha256(makeLoaderInstallImage(stub, app, loader)), VECTOR_SHA256);
	assert.equal(checkSlotImage(app), null);
	assert.equal(checkStubImage(stub), null);
	assert.equal(checkLoaderImage(loader), null);
});

test("SimLoader adopts, decides and swaps on its own", () => {
	const loader = new SimLoader({ app: old() });
	assert.equal(loader.boot().outcome, "app");
	assert.equal(loader.record.a.state, SLOT.CONFIRMED);
	assert.equal(loader.boot({ request: "rollback" }).outcome, "app", "nothing to roll back to");
	assert.equal(loader.boot({ request: "stay" }).outcome, "loader");
	const empty = new SimLoader();
	assert.deepEqual(empty.boot(), { outcome: "loader", stay: 3 });
});
