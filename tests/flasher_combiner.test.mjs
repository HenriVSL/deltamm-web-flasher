// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// The combiner: image checks, the boot slot, finding and cutting the factory file.
// The real AnyTone files are read only from outside the repository and only when present
// (DMM_STOCK_CDD / DMM_STOCK_ZIP override the default paths); nothing of them is stored here.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, openAsBlob, readFileSync } from "node:fs";
import { basename } from "node:path";
import { crc32, le32, putLe32, sha256 } from "../static/js/bytes.js";
import {
	checkImage, checkStockFiles, extractBootProgram, fillSlot, findFactoryCdd, findSlot, identifyFactory, makeUpdateFiles,
	slotState, IMAGE_MAX_BYTES, PROGRAM_SHA256, SLOT_CAPACITY, SLOT_MAGIC,
} from "../static/js/flasher/combiner.js";
import { makeSimFactory, makeSimFactoryZip, makeSimImage, pseudoRandom } from "../static/js/flasher/sim.js";

const STOCK_CDD = process.env.DMM_STOCK_CDD ?? "/home/hene/Documents/AnytoneSoftware/stock-v4.00/fw/D878UVII_V4.00_20250725.CDD";
const STOCK_ZIP = process.env.DMM_STOCK_ZIP ?? "/home/hene/Documents/AnytoneSoftware/D878UVII PLUS V4.00 official release 250815.zip";

function vectors(stack, reset, size = 64) {
	const b = new Uint8Array(size);
	putLe32(b, 0, stack);
	putLe32(b, 4, reset);
	return b;
}

test("checkImage", () => {
	assert.equal(checkImage(makeSimImage()), null);
	assert.equal(checkImage(vectors(0x20018000, 0x08004001)), null);
	assert.match(checkImage(new Uint8Array(4)), /empty/);
	assert.match(checkImage(vectors(0x20000000, 0x08004001, IMAGE_MAX_BYTES + 1)), /more than fits/);
	assert.equal(checkImage(vectors(0x20000000, 0x08004001, IMAGE_MAX_BYTES)), null);
	assert.match(checkImage(vectors(0x1fff0000, 0x08004001)), /stack pointer 0x1fff0000 is not in RAM/);
	assert.match(checkImage(vectors(0x20018008, 0x08004001)), /stack pointer/);
	assert.match(checkImage(vectors(0x20000004, 0x08004001)), /stack pointer/);
	assert.match(checkImage(vectors(0x20018000, 0x08004000)), /reset handler 0x08004000/); // not Thumb
	assert.match(checkImage(vectors(0x20018000, 0x08003ff1)), /reset handler/); // below the image
	assert.match(checkImage(vectors(0x20018000, 0x08004041)), /reset handler/); // past its end (64 bytes)
	assert.equal(checkImage(vectors(0x20018000, 0x0800403f)), null);
});

test("slot: empty, filled, missing", () => {
	const empty = makeSimImage();
	assert.equal(slotState(empty), "empty");
	assert.equal(findSlot(empty).offset, 0x40000);
	const program = pseudoRandom(SLOT_CAPACITY, 42);
	const filled = fillSlot(empty, program);
	assert.notEqual(filled, empty);
	assert.equal(slotState(empty), "empty", "the input is not changed");
	assert.equal(filled.length, empty.length);
	const slot = findSlot(filled);
	assert.equal(slot.state, "filled");
	assert.equal(slot.length, SLOT_CAPACITY);
	assert.equal(slot.crc, crc32(program));
	assert.deepEqual(filled.subarray(0x40000 + 32, 0x40000 + 32 + 2048), program);
	// Only the length, CRC and data differ.
	for (let i = 0; i < empty.length; i++) if (i < 0x40000 + 24 || i >= 0x40000 + 2080) assert.equal(filled[i], empty[i]);
	assert.equal(slotState(makeSimImage({ slotAt: null })), "missing");
});

test("slot: refusals", () => {
	const program = pseudoRandom(SLOT_CAPACITY, 42);
	const filled = fillSlot(makeSimImage(), program);
	assert.throws(() => fillSlot(filled, program), /already holds/);
	assert.throws(() => fillSlot(makeSimImage({ slotAt: null }), program), /no boot slot/);
	assert.throws(() => fillSlot(makeSimImage(), program.subarray(0, 100)), /2048 bytes/);

	const twice = makeSimImage();
	twice.set(SLOT_MAGIC, 0x50000);
	assert.equal(slotState(twice), "several");
	assert.throws(() => fillSlot(twice, program), /2 times/);

	const unaligned = makeSimImage({ slotAt: 0x40002 });
	assert.equal(findSlot(unaligned).state, "invalid");
	assert.match(findSlot(unaligned).message, /aligned/);

	const version = makeSimImage();
	putLe32(version, 0x40000 + 16, 2);
	assert.match(findSlot(version).message, /version 2/);
	const capacity = makeSimImage();
	putLe32(capacity, 0x40000 + 20, 4096);
	assert.match(findSlot(capacity).message, /4096/);

	const dirty = makeSimImage();
	dirty[0x40000 + 32 + 5] = 1;
	assert.equal(slotState(dirty), "invalid");
	assert.throws(() => fillSlot(dirty, program), /damaged/);

	const badCrc = filled.slice();
	badCrc[0x40000 + 40] ^= 0xff;
	assert.equal(slotState(badCrc), "invalid");

	const short = makeSimImage().subarray(0, 0x40000 + 100);
	assert.match(findSlot(short).message, /past the end/);
});

test("factory: identify, cut, refuse unknown files", async () => {
	const sim = await makeSimFactory();
	const opts = { factories: sim.factories, programSha256: sim.programSha256 };
	assert.equal((await identifyFactory(sim.cdd, opts)).name, "Simulated D878UVII V9.99");
	assert.equal(await identifyFactory(sim.cdd), null, "not in the real table");
	const { program, factory } = await extractBootProgram(sim.cdd, opts);
	assert.deepEqual(program, sim.program);
	assert.equal(factory.offset, 0x7a002);
	await assert.rejects(extractBootProgram(sim.cdd), /not one of the known/);
	await assert.rejects(extractBootProgram(sim.cdd, { ...opts, programSha256: "00".repeat(32) }), /not the baseband boot program/);
	await assert.rejects(extractBootProgram(sim.cdd, { factories: [{ ...sim.factories[0], offset: sim.cdd.length - 10 }] }), /too short/);
});

test("factory: finds the D878UVII .CDD in a zip, ignoring BHT_BOARD and ICON files", async () => {
	const sim = await makeSimFactory();
	const zip = new File([makeSimFactoryZip(sim)], "release.zip");
	const found = await findFactoryCdd(zip);
	assert.equal(found.name, "D878UVII_V9.99_SIM.CDD");
	assert.deepEqual(found.cdd, sim.cdd);
	assert.deepEqual(found.spi, sim.spi);
	assert.deepEqual(found.cdi, sim.cdi);
	assert.equal(checkStockFiles({ image: found.cdd, spi: found.spi, cdi: found.cdi }), null);

	const single = await findFactoryCdd(new File([sim.cdd], "D878UVII_V9.99_SIM.CDD"));
	assert.deepEqual(single.cdd, sim.cdd);
	assert.equal(single.spi, null);
	const three = await findFactoryCdd([new File([sim.cdd], "X.CDD"), new File([sim.cdi], "X.cdi"), new File([sim.spi], "x.SPI")]);
	assert.deepEqual([three.cdd, three.spi, three.cdi], [sim.cdd, sim.spi, sim.cdi]);

	await assert.rejects(findFactoryCdd(new File([sim.cdd], "firmware.bin")), /no D878UVII firmware/);
	await assert.rejects(findFactoryCdd(new File([sim.cdd], "BHT_BOARD_H_V2.00.CDD")), /no D878UVII firmware/);
	await assert.rejects(findFactoryCdd([new File([sim.cdd], "A.CDD"), new File([sim.cdd], "B.CDD")]), /several/);
});

test("stock files check and update files for dmm-radio", async () => {
	const sim = await makeSimFactory();
	const stock = { image: sim.cdd, spi: sim.spi, cdi: sim.cdi };
	assert.equal(checkStockFiles(stock), null);
	assert.match(checkStockFiles({ ...stock, spi: null }), /missing/);
	assert.match(checkStockFiles({ ...stock, image: sim.cdd.subarray(1) }), /lengths/);
	const wrongModel = sim.spi.slice();
	wrongModel[16] = 0x39;
	assert.match(checkStockFiles({ ...stock, spi: wrongModel }), /not for the D878UVII/);
	const image = makeSimImage({ size: 1234 * 32, slotAt: 0x1000 });
	const files = makeUpdateFiles(stock, image);
	assert.equal(checkStockFiles(files), null);
	assert.equal(le32(files.spi, 6), image.length);
	assert.equal(le32(sim.spi, 6), sim.cdd.length, "the input is not changed");
});

test("real AnyTone V4.00 .CDD (skipped when absent)", { skip: !existsSync(STOCK_CDD) && `no ${STOCK_CDD}` }, async () => {
	const cdd = new Uint8Array(readFileSync(STOCK_CDD));
	assert.equal((await identifyFactory(cdd)).name, "D878UVII V4.00");
	assert.equal(checkImage(cdd), null, "the factory image passes the image check");
	const { program } = await extractBootProgram(cdd);
	assert.equal(await sha256(program), PROGRAM_SHA256);
	assert.equal(await sha256(program), "743515b9f7cd90737c1fff29b652b7558bc5a56487ec38df4fdea8877e7a619a");
	const combined = fillSlot(makeSimImage(), program);
	assert.equal(slotState(combined), "filled");
	const dir = STOCK_CDD.slice(0, -4);
	if (existsSync(dir + ".spi") && existsSync(dir + ".CDI")) {
		const found = await findFactoryCdd([new File([cdd], basename(STOCK_CDD)), new File([readFileSync(dir + ".spi")], basename(dir) + ".spi"), new File([readFileSync(dir + ".CDI")], basename(dir) + ".CDI")]);
		assert.equal(checkStockFiles({ image: found.cdd, spi: found.spi, cdi: found.cdi }), null);
	}
});

test("real AnyTone V4.00 release zip (skipped when absent)", { skip: !existsSync(STOCK_ZIP) && `no ${STOCK_ZIP}` }, async () => {
	const blob = await openAsBlob(STOCK_ZIP);
	const zip = new File([blob], basename(STOCK_ZIP));
	const found = await findFactoryCdd(zip);
	assert.equal(found.name, "D878UVII_V4.00_20250725.CDD");
	assert.equal(checkStockFiles({ image: found.cdd, spi: found.spi, cdi: found.cdi }), null);
	const { program, factory } = await extractBootProgram(found.cdd);
	assert.equal(factory.name, "D878UVII V4.00");
	assert.equal(await sha256(program), "743515b9f7cd90737c1fff29b652b7558bc5a56487ec38df4fdea8877e7a619a");
});

// The real empty-slot DeltaMM 0.26.0 build, filled from the V4.00 .CDD, must give the firmware build's own result.
const DMM_IMAGE = process.env.DMM_EMPTY_IMAGE ?? "/home/hene/Documents/AnytoneSoftware/wt/web-boot-slot/build/fw-empty/boards/anytone_d878uv2/deltamm.bin";
const DMM_IMAGE_SHA256 = "a5f142ff0b3ad1a581abcba87f973d21d877f1d8e0311038e76478ef42c8422f";
const DMM_FILLED_SHA256 = "00f917cbc7a5e7dc10a26c627232fe9a52af0d530c8641b5ea1e86ed5aee4973";

test("real DeltaMM image filled from the real V4.00 .CDD (skipped when either is absent)",
	{ skip: !(existsSync(DMM_IMAGE) && existsSync(STOCK_CDD)) && "real image or .CDD absent" },
	async (t) => {
		const image = new Uint8Array(readFileSync(DMM_IMAGE));
		if ((await sha256(image)) !== DMM_IMAGE_SHA256) {
			t.skip(`${DMM_IMAGE} is not the expected 0.26.0 build (rebuilt?)`);
			return;
		}
		const slot = findSlot(image);
		assert.equal(slot.state, "empty");
		assert.equal(slot.offset, 0x2f220);
		assert.equal(checkImage(image), null);
		const { program } = await extractBootProgram(new Uint8Array(readFileSync(STOCK_CDD)));
		const filled = fillSlot(image, program);
		assert.equal(filled.length, 204488);
		assert.equal(await sha256(filled), DMM_FILLED_SHA256);
		assert.equal(checkImage(filled), null);
	});
